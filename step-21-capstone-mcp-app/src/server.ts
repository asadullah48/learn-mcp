import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import * as z from "zod";
import { env } from "cloudflare:workers";
import { createConfirmationCodec } from "./security/confirmation";
import { requireScopesForEveryTool } from "./security/scopes";
import { markUntrusted } from "./security/untrusted";
import { auditEveryTool } from "./security/audit";
import { confirmationFields, confirmationOutput, confirmBeforeActing } from "./security/confirm-tool";
import { DatabaseNotConfigured, forTenant } from "./db";
import { inviteMember, listMyCompanies, MemberError, removeMember } from "./members";
import { readSettings, saveSettings } from "./settings";
import type { TenantContext } from "./tenant";
import { registerWidgets, WIDGETS } from "./widgets";
import { CSV_HEADER, IMPORT_ROLE, ImportQueueError, importStatus, MAX_CSV_CHARS, MAX_ROWS, readImportCsv, startImport } from "./imports";
import {
  addProduct,
  addSupplier,
  FORM_PRODUCT_LIMIT,
  inventoryKpis,
  listMovements,
  listStock,
  listSuppliers,
  MOVEMENT_REASONS,
  recordMovement,
  reorderChoices,
  ToolInputError,
} from "./inventory";
import {
  DECISION_TIMEOUT,
  getPurchaseOrder,
  listPurchaseOrders,
  MAX_LINES,
  MAX_REMINDERS,
  PO_STATUSES,
  sendDecision,
  sendDelivery,
  startPurchaseOrder,
  type PurchaseOrder,
} from "./purchase-orders";

/**
 * Builds a brand-new MCP server for ONE request (see worker.ts).
 * Tool names, descriptions and schemas are prompts: the model never reads
 * our code, only these words, so they say exactly when to use each tool, and
 * which screen (widget) it shows.
 *
 * Roles: a company ADMIN is a MANAGER (approves orders, changes products,
 * settings and counts); a MEMBER is STAFF (records stock, drafts orders,
 * confirms deliveries). No tool accepts a company or user id: the company is
 * tenant.orgId and the user is tenant.userId, from the verified token.
 */

/** A tool error the model can read and act on, instead of a thrown exception. */
function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

const MANAGER_ONLY = (action: string) =>
  toolError(`403 Forbidden: only a company manager (admin) can ${action}. Ask a manager of your company to do it.`);

/** Turns any failure into a short, safe message (no rows, no SQL). */
function failure(err: unknown, tenant: TenantContext) {
  if (err instanceof ToolInputError || err instanceof MemberError) return toolError(err.message);
  if (err instanceof DatabaseNotConfigured) {
    return toolError("The inventory database is not connected yet (the HYPERDRIVE binding is missing). Tell the user to set it up, then try again.");
  }
  console.error(`org:${tenant.orgId} request:${tenant.requestId} error:`, err instanceof Error ? err.message : String(err));
  return toolError("The inventory database could not answer right now. Try again in a moment.");
}

const sku = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9._-]{1,40}$/, "A SKU has 1-40 letters, digits, dots, dashes or underscores.")
  .describe("The product's SKU exactly as list_stock shows it, e.g. TAPE-48.");
const poRef = z
  .string()
  .trim()
  .regex(/^[Pp][Oo]-[0-9]{4,10}$/, "A purchase order reference looks like PO-0001.")
  .describe("The purchase order reference, e.g. PO-0001.");

const stockItem = z.object({
  sku: z.string(),
  name: z.string(),
  unit: z.string(),
  supplier: z.string().nullable(),
  on_hand: z.number(),
  reorder_level: z.number(),
  reorder_qty: z.number(),
  unit_cost: z.number(),
  stock_value: z.number(),
  status: z.enum(["out", "low", "ok"]),
});

const purchaseOrder = z.object({
  po_ref: z.string(),
  supplier: z.string(),
  supplier_email: z.string().nullable(),
  status: z.string(),
  note: z.string().nullable(),
  created_by: z.string(),
  created_at: z.string(),
  decided_by: z.string().nullable(),
  decided_at: z.string().nullable(),
  decision_note: z.string().nullable(),
  received_at: z.string().nullable(),
  reminders_sent: z.number(),
  status_reason: z.string().nullable(),
  currency: z.string(),
  total: z.number(),
  lines: z.array(z.object({ sku: z.string(), name: z.string(), quantity: z.number(), unit_cost: z.number(), line_total: z.number() })),
});

function describePo(po: PurchaseOrder): string {
  const lines = po.lines.map((l) => `  ${l.quantity} x ${l.name} (${l.sku}) @ ${l.unit_cost} = ${l.line_total}`).join("\n");
  return (
    `${po.po_ref} to ${po.supplier}: ${po.status.replace("_", " ")}, total ${po.currency} ${po.total}.\n${lines}` +
    (po.status_reason ? `\n${po.status_reason}` : "") +
    (po.note ? `\nNote: ${po.note}` : "")
  );
}

export interface ServerOptions {
  tenant: TenantContext;
}

export function createServer(options: ServerOptions): McpServer {
  const { tenant } = options;
  // Step 16: confirmations are sealed with an HMAC key and bound to THIS
  // company and user; the SDK verifies every echoed requestState before any
  // handler runs. Without a key, every echoed state is refused (fail closed).
  const confirmCodec = createConfirmationCodec(env.CONFIRM_HMAC_KEY, tenant);
  const server = new McpServer(
    { name: "stockroom-inventory", version: "1.0.0" },
    {
      requestState: {
        verify: async (state, ctx) => {
          if (!confirmCodec) throw new Error("not_configured");
          return confirmCodec.verify(state, ctx);
        },
      },
    },
  );
  // Every tool needs inventory:read or inventory:write (from its annotations),
  // and every call writes one audit line (who, which tool, outcome).
  requireScopesForEveryTool(server);
  auditEveryTool(server, tenant);
  registerWidgets(server);
  const isManager = tenant.role === "admin";

  // -------------------------------------------------------------------
  // Stock
  // -------------------------------------------------------------------
  registerAppTool(
    server,
    "list_stock",
    {
      title: "Stock levels",
      description:
        "Show the company's products with stock on hand, reorder level, supplier and a status (ok, low, out), as an interactive STOCK TABLE. Use this when the user wants to see, find or check stock ('what's in stock', 'how many Tape do we have', 'show low stock'). Set low_only to show only products at or below their reorder level. Do not use it for headline numbers (use get_inventory_dashboard) or to reorder (use open_reorder_form). Returns at most `limit` products; if nextCursor is present, pass it back as cursor for the next page.",
      inputSchema: z.object({
        search: z.string().trim().min(1).max(100).optional().describe("Part of a product name or SKU, e.g. 'tape'."),
        low_only: z.boolean().default(false).describe("Only products at or below their reorder level."),
        limit: z.number().int().min(1).max(50).default(25).describe("Products per page, 1-50. Default 25."),
        cursor: z.string().max(20).optional().describe("The nextCursor from the previous list_stock call."),
      }),
      outputSchema: z.object({ items: z.array(stockItem), nextCursor: z.string().optional() }),
      _meta: { ui: { resourceUri: WIDGETS.stockTable.uri } },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ search, low_only, limit, cursor }) => {
      try {
        const result = await forTenant(env, tenant, (db) => listStock(db, tenant.orgId, { search, lowOnly: low_only, limit, cursor }));
        const text = result.items.length
          ? result.items.map((i) => `- ${i.sku} ${i.name}: ${i.on_hand} ${i.unit} (reorder at ${i.reorder_level}) ${i.status.toUpperCase()}`).join("\n") +
            (result.nextCursor ? `\nMore products exist: call list_stock again with cursor "${result.nextCursor}".` : "")
          : "No products match.";
        return { content: [{ type: "text", text: result.items.length ? markUntrusted(text) : text }], structuredContent: result };
      } catch (err) {
        return failure(err, tenant);
      }
    },
  );

  registerAppTool(
    server,
    "get_inventory_dashboard",
    {
      title: "Inventory dashboard",
      description:
        "Show the company's inventory at a glance as a KPI DASHBOARD: stock value, number of products, low and out-of-stock counts, purchase orders waiting for approval, awaiting delivery and overdue, plus the five products that need attention most. Use this for 'how is our stock', 'give me an overview', 'what needs attention today' or the start of a weekly stock check.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        currency: z.string(),
        products: z.number(),
        stock_value: z.number(),
        low_stock: z.number(),
        out_of_stock: z.number(),
        pending_approval: z.number(),
        awaiting_delivery: z.number(),
        overdue_deliveries: z.number(),
        attention: z.array(z.object({ sku: z.string(), name: z.string(), on_hand: z.number(), reorder_level: z.number(), status: z.enum(["out", "low", "ok"]) })),
      }),
      _meta: { ui: { resourceUri: WIDGETS.kpiDashboard.uri } },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const result = await forTenant(env, tenant, async (db) => ({
          ...(await inventoryKpis(db, tenant.orgId)),
          currency: (await readSettings(db, tenant.orgId)).currency,
        }));
        const text =
          `Stock value ${result.currency} ${result.stock_value} across ${result.products} products. ` +
          `${result.low_stock} low, ${result.out_of_stock} out of stock. ` +
          `Purchase orders: ${result.pending_approval} waiting for approval, ${result.awaiting_delivery} awaiting delivery (${result.overdue_deliveries} overdue).` +
          (result.attention.length ? `\nNeeds attention: ${result.attention.map((a) => `${a.name} (${a.on_hand}/${a.reorder_level})`).join(", ")}.` : "");
        return { content: [{ type: "text", text: result.attention.length ? markUntrusted(text) : text }], structuredContent: result };
      } catch (err) {
        return failure(err, tenant);
      }
    },
  );

  server.registerTool(
    "record_stock_movement",
    {
      title: "Record a stock movement",
      description:
        "Record one change to a product's stock: 'receipt' (goods came in, not from a purchase order), 'sale' (goods went out) or 'adjustment' (a correction, for example breakage; managers only; quantity may be negative). Give quantities as positive numbers for receipts and sales. A sale that would take stock below zero is refused. For goods arriving on a purchase order, use confirm_delivery instead; for a full count of many products, use import_stock_count.",
      inputSchema: z.object({
        sku,
        reason: z.enum(MOVEMENT_REASONS).describe("receipt, sale or adjustment."),
        quantity: z.number().int().min(-1_000_000).max(1_000_000).refine((q) => q !== 0, "The quantity must not be 0.").describe("How many units. Positive for receipt and sale; an adjustment may be negative."),
        note: z.string().trim().max(500).optional().describe("A short reason, e.g. 'two cartons damaged'."),
      }),
      outputSchema: z.object({ sku: z.string(), name: z.string(), change: z.number(), on_hand: z.number(), status: z.enum(["out", "low", "ok"]) }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args) => {
      if (args.reason === "adjustment" && !isManager) return MANAGER_ONLY("record a stock adjustment");
      if (args.reason !== "adjustment" && args.quantity < 0) return toolError("Give a positive quantity for a receipt or a sale.");
      try {
        const r = await forTenant(env, tenant, (db) => recordMovement(db, tenant.orgId, tenant.userId, args));
        const text = `${r.name} (${r.sku}): ${r.change > 0 ? "+" : ""}${r.change}, now ${r.on_hand} on hand (${r.status}).`;
        return { content: [{ type: "text", text }], structuredContent: r };
      } catch (err) {
        return failure(err, tenant);
      }
    },
  );

  server.registerTool(
    "list_stock_movements",
    {
      title: "Stock history",
      description:
        "Show the stock HISTORY: every movement in or out (receipt, sale, adjustment, count), newest first, with date, change and note. Use this for 'what came in and went out', 'show the history of thread cones', 'why did labels drop' or 'who adjusted cartons'. Give sku for one product only, and reason to show only one kind of movement. For current balances use list_stock instead. Returns at most `limit` movements; if nextCursor is present, pass it back as cursor for older ones.",
      inputSchema: z.object({
        sku: sku.optional().describe("Only this product's history, e.g. 'THR-BLK'. Leave out for all products."),
        reason: z.enum(["receipt", "sale", "adjustment", "count"]).optional().describe("Only this kind of movement: receipt (in), sale (out), adjustment or count."),
        limit: z.number().int().min(1).max(50).default(20).describe("Movements per page, 1-50. Default 20."),
        cursor: z.string().max(20).optional().describe("The nextCursor from the previous list_stock_movements call."),
      }),
      outputSchema: z.object({
        items: z.array(
          z.object({
            movement_id: z.string(),
            at: z.string(),
            sku: z.string(),
            name: z.string(),
            reason: z.enum(["receipt", "sale", "adjustment", "count"]),
            change: z.number(),
            ref: z.string().nullable(),
            note: z.string().nullable(),
          }),
        ),
        nextCursor: z.string().optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ sku: oneSku, reason, limit, cursor }) => {
      try {
        const result = await forTenant(env, tenant, (db) => listMovements(db, tenant.orgId, { sku: oneSku, reason, limit, cursor }));
        if (!result.items.length) return { content: [{ type: "text", text: "No stock movements match." }], structuredContent: result };
        const text =
          result.items
            .map((m) => `- ${m.at.slice(0, 16).replace("T", " ")} ${m.sku} ${m.name}: ${m.change > 0 ? "+" : ""}${m.change} (${m.reason})${m.ref ? ` ref ${m.ref}` : ""}${m.note ? ` note: ${m.note}` : ""}`)
            .join("\n") + (result.nextCursor ? `\nOlder movements exist: call list_stock_movements again with cursor "${result.nextCursor}".` : "");
        // Notes and names are typed by people, so the model reads them as data.
        return { content: [{ type: "text", text: markUntrusted(text) }], structuredContent: result };
      } catch (err) {
        return failure(err, tenant);
      }
    },
  );

  server.registerTool(
    "add_product",
    {
      title: "Add a product",
      description:
        "Add a new product to the company's catalog, with its SKU, unit, unit cost, reorder level, reorder quantity and (optionally) its usual supplier. Managers only. Stock starts at 0: record a receipt or a count afterwards.",
      inputSchema: z.object({
        sku,
        name: z.string().trim().min(1).max(200).describe("Product name, e.g. 'Packing tape 48mm'."),
        unit: z.string().trim().min(1).max(20).default("pcs").describe("Unit of stock, e.g. pcs, box, kg. Default pcs."),
        unit_cost: z.number().min(0).max(100_000_000).describe("Cost of one unit from the supplier, in the company's currency."),
        reorder_level: z.number().int().min(0).max(1_000_000).default(0).describe("Reorder when stock is at or below this."),
        reorder_qty: z.number().int().min(1).max(1_000_000).default(1).describe("How many to order at a time."),
        supplier: z.string().trim().min(1).max(200).optional().describe("The usual supplier's name, exactly as list_suppliers shows it."),
      }),
      outputSchema: stockItem,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args) => {
      if (!isManager) return MANAGER_ONLY("add products");
      try {
        const p = await forTenant(env, tenant, (db) => addProduct(db, tenant.orgId, args));
        return { content: [{ type: "text", text: `Added ${p.name} (${p.sku}), reorder at ${p.reorder_level}.` }], structuredContent: p };
      } catch (err) {
        return failure(err, tenant);
      }
    },
  );

  server.registerTool(
    "list_suppliers",
    {
      title: "List suppliers",
      description: "List the company's suppliers with email, phone, lead time in days and how many products each supplies. Use it before creating a purchase order or adding a product.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        suppliers: z.array(z.object({ name: z.string(), email: z.string().nullable(), phone: z.string().nullable(), lead_time_days: z.number(), products: z.number() })),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const suppliers = await forTenant(env, tenant, (db) => listSuppliers(db, tenant.orgId));
        const text = suppliers.length
          ? suppliers.map((s) => `- ${s.name}: ${s.products} products, lead time ${s.lead_time_days} days${s.email ? `, ${s.email}` : ""}`).join("\n")
          : "No suppliers yet. A manager can add one with add_supplier.";
        return { content: [{ type: "text", text: suppliers.length ? markUntrusted(text) : text }], structuredContent: { suppliers } };
      } catch (err) {
        return failure(err, tenant);
      }
    },
  );

  server.registerTool(
    "add_supplier",
    {
      title: "Add a supplier",
      description: "Add a supplier to the company, with optional email and phone and its usual lead time in days. Managers only.",
      inputSchema: z.object({
        name: z.string().trim().min(1).max(200).describe("Supplier name, e.g. 'Karachi Packaging Co'."),
        email: z.email().max(254).optional().describe("Supplier's order email."),
        phone: z.string().trim().max(40).optional().describe("Supplier's phone number."),
        lead_time_days: z.number().int().min(0).max(365).default(7).describe("Usual days from order to delivery. Default 7."),
      }),
      outputSchema: z.object({ name: z.string(), email: z.string().nullable(), phone: z.string().nullable(), lead_time_days: z.number(), products: z.number() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args) => {
      if (!isManager) return MANAGER_ONLY("add suppliers");
      try {
        const s = await forTenant(env, tenant, (db) => addSupplier(db, tenant.orgId, args));
        return { content: [{ type: "text", text: `Added supplier ${s.name}.` }], structuredContent: s };
      } catch (err) {
        return failure(err, tenant);
      }
    },
  );

  // -------------------------------------------------------------------
  // Purchase orders (the Workflow extra)
  // -------------------------------------------------------------------
  registerAppTool(
    server,
    "open_reorder_form",
    {
      title: "Open the reorder form",
      description:
        "Show an interactive REORDER FORM: every low or out-of-stock product, grouped by supplier, with a suggested quantity the user can change, then a button that creates the purchase order (with create_purchase_order). Use this when the user wants to reorder, restock or 'order what we're short of'. This tool itself changes nothing. If the chat app shows no form, read the suggestions to the user and call create_purchase_order with what they agree.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        currency: z.string(),
        suppliers: z.array(
          z.object({
            name: z.string(),
            lead_time_days: z.number(),
            lines: z.array(z.object({ sku: z.string(), name: z.string(), on_hand: z.number(), reorder_level: z.number(), suggested_qty: z.number(), unit_cost: z.number() })),
          }),
        ),
        unassigned: z.array(z.object({ sku: z.string(), name: z.string(), on_hand: z.number(), reorder_level: z.number(), suggested_qty: z.number(), unit_cost: z.number() })),
        all_products: z.array(z.object({ sku: z.string(), name: z.string(), supplier: z.string().nullable(), unit_cost: z.number() })),
      }),
      _meta: { ui: { resourceUri: WIDGETS.reorderForm.uri } },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const result = await forTenant(env, tenant, async (db) => ({
          ...(await reorderChoices(db, tenant.orgId)),
          currency: (await readSettings(db, tenant.orgId)).currency,
        }));
        const lines = result.suppliers.flatMap((s) => s.lines.map((l) => `- ${s.name}: ${l.suggested_qty} x ${l.name} (${l.sku}), on hand ${l.on_hand}`));
        const text =
          (lines.length ? `Suggested reorders:\n${lines.join("\n")}` : "Nothing is low on stock right now.") +
          (result.unassigned.length ? `\n${result.unassigned.length} low products have no supplier set, so they can't be ordered yet.` : "") +
          (result.all_products.length >= FORM_PRODUCT_LIMIT ? `\nOnly the first ${FORM_PRODUCT_LIMIT} products are offered.` : "");
        return { content: [{ type: "text", text: lines.length ? markUntrusted(text) : text }], structuredContent: result };
      } catch (err) {
        return failure(err, tenant);
      }
    },
  );

  registerAppTool(
    server,
    "create_purchase_order",
    {
      title: "Create a purchase order",
      description:
        `Create a purchase order to one supplier, with one or more SKUs and quantities, shown as a PURCHASE ORDER CARD. Prices are each product's unit cost. The order starts as 'pending approval' and waits up to ${DECISION_TIMEOUT} for a manager to approve or reject it; nothing is sent to the supplier and no stock changes until it is approved and the delivery is confirmed. Staff and managers may create orders. Use it when the user has agreed what to order (often from the reorder form).`,
      inputSchema: z.object({
        supplier: z.string().trim().min(1).max(200).describe("The supplier's name exactly as list_suppliers shows it."),
        lines: z
          .array(z.object({ sku, quantity: z.number().int().min(1).max(1_000_000).describe("Units to order.") }))
          .min(1)
          .max(MAX_LINES)
          .describe(`The products and quantities, at most ${MAX_LINES} lines, each SKU once.`),
        note: z.string().trim().max(500).optional().describe("A note for the approver or supplier, e.g. 'needed before Eid'."),
      }),
      outputSchema: purchaseOrder,
      _meta: { ui: { resourceUri: WIDGETS.poCard.uri } },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args) => {
      try {
        const po = await startPurchaseOrder(env, tenant, args);
        const text = `${describePo(po)}\nIt is waiting for a manager to approve it with approve_purchase_order.`;
        return { content: [{ type: "text", text: markUntrusted(text) }], structuredContent: po };
      } catch (err) {
        return failure(err, tenant);
      }
    },
  );

  registerAppTool(
    server,
    "get_purchase_order",
    {
      title: "Show a purchase order",
      description:
        "Show one purchase order as a PURCHASE ORDER CARD: supplier, lines, total, status (pending approval, approved, received, rejected, expired), who decided, and any delivery reminders. Use it when the user asks about a specific order, e.g. 'show PO-0003' or 'has the tape order arrived'.",
      inputSchema: z.object({ po_ref: poRef }),
      outputSchema: purchaseOrder,
      _meta: { ui: { resourceUri: WIDGETS.poCard.uri } },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ po_ref }) => {
      try {
        const po = await forTenant(env, tenant, (db) => getPurchaseOrder(db, tenant.orgId, po_ref));
        return { content: [{ type: "text", text: markUntrusted(describePo(po)) }], structuredContent: po };
      } catch (err) {
        return failure(err, tenant);
      }
    },
  );

  server.registerTool(
    "list_purchase_orders",
    {
      title: "List purchase orders",
      description:
        `List the company's purchase orders, newest first, with supplier, status, number of lines, total and delivery reminders. Filter by status to answer 'what needs approval' (pending_approval) or 'what are we still waiting for' (approved). An approved order with reminders is overdue: after ${MAX_REMINDERS} reminders it expires.`,
      inputSchema: z.object({
        status: z.enum(PO_STATUSES).optional().describe("Only orders with this status."),
        limit: z.number().int().min(1).max(50).default(20).describe("How many orders, 1-50. Default 20."),
      }),
      outputSchema: z.object({
        orders: z.array(z.object({ po_ref: z.string(), supplier: z.string(), status: z.string(), lines: z.number(), total: z.number(), created_at: z.string(), reminders_sent: z.number() })),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ status, limit }) => {
      try {
        const orders = await forTenant(env, tenant, (db) => listPurchaseOrders(db, tenant.orgId, status ?? null, limit));
        const text = orders.length
          ? orders.map((o) => `- ${o.po_ref} ${o.supplier}: ${o.status.replace("_", " ")}, ${o.lines} lines, total ${o.total}${o.reminders_sent ? `, ${o.reminders_sent} reminders (overdue)` : ""}`).join("\n")
          : "No purchase orders match.";
        return { content: [{ type: "text", text: orders.length ? markUntrusted(text) : text }], structuredContent: { orders } };
      } catch (err) {
        return failure(err, tenant);
      }
    },
  );

  const decisionOutput = z.object({ po_ref: z.string(), decision: z.string(), sent: z.boolean(), ...confirmationOutput });

  for (const decision of ["approve", "reject"] as const) {
    const word = decision === "approve" ? "APPROVE" : "REJECT";
    server.registerTool(
      `${decision}_purchase_order`,
      {
        title: decision === "approve" ? "Approve a purchase order" : "Reject a purchase order",
        description:
          (decision === "approve"
            ? "Approve a purchase order that is pending approval, committing the company to pay the supplier. After approval the order waits for the goods; confirm_delivery adds them to stock. "
            : "Reject a purchase order that is pending approval. It is closed and cannot be approved later. ") +
          `Managers only. The user must confirm by typing ${word}: the server asks with a form or, in clients without forms, returns a confirmationToken; then call again with the same po_ref plus confirmationToken and confirmWord (exactly what the user typed). The decision is applied by the order's approval process within seconds, after it re-checks that the user is still a manager.`,
        inputSchema: z.object({
          po_ref: poRef,
          note: z.string().trim().max(500).optional().describe("Why, in a few words (kept on the order)."),
          ...confirmationFields,
        }),
        outputSchema: decisionOutput,
        annotations: { readOnlyHint: false, destructiveHint: decision === "reject", idempotentHint: true, openWorldHint: false },
      },
      async ({ po_ref, note, confirmationToken, confirmWord }, ctx) => {
        if (!isManager) return MANAGER_ONLY(`${decision} purchase orders`);
        const ref = po_ref.toUpperCase();
        try {
          const po = await forTenant(env, tenant, (db) => getPurchaseOrder(db, tenant.orgId, ref));
          if (po.status !== "pending_approval") return toolError(`${ref} is ${po.status.replace("_", " ")}, so it can't be ${decision}d.`);
          const confirmed = await confirmBeforeActing({
            codec: confirmCodec,
            ctx,
            call: { tool: `${decision}_purchase_order`, args: { po_ref: ref } },
            word,
            summary: `This will ${decision} ${ref} to ${po.supplier} for ${po.currency} ${po.total} (${po.lines.length} lines).`,
            confirmationToken,
            confirmWord,
            previewOutput: { po_ref: ref, decision, sent: false },
          });
          if (!confirmed.proceed) return confirmed.result as CallToolResult;
          await sendDecision(env, tenant, ref, decision, note);
          return {
            content: [{ type: "text", text: `Sent: ${ref} will be ${decision}d within seconds. Use get_purchase_order to see it.` }],
            structuredContent: { po_ref: ref, decision, sent: true },
          };
        } catch (err) {
          return failure(err, tenant);
        }
      },
    );
  }

  server.registerTool(
    "confirm_delivery",
    {
      title: "Confirm a delivery",
      description:
        "Confirm that the goods on an APPROVED purchase order have arrived. The order's approval process re-checks that the user is still in the company, then adds every line to stock as a receipt (once only, even if confirmed twice) and marks the order received. Staff and managers may confirm. For goods that arrived without a purchase order, use record_stock_movement with reason receipt.",
      inputSchema: z.object({ po_ref: poRef }),
      outputSchema: z.object({ po_ref: z.string(), sent: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ po_ref }) => {
      const ref = po_ref.toUpperCase();
      try {
        await sendDelivery(env, tenant, ref);
        return {
          content: [{ type: "text", text: `Delivery of ${ref} recorded: the stock is added within seconds. Use list_stock or get_purchase_order to check.` }],
          structuredContent: { po_ref: ref, sent: true },
        };
      } catch (err) {
        return failure(err, tenant);
      }
    },
  );

  // -------------------------------------------------------------------
  // Stock counts from a CSV (the Queues extra)
  // -------------------------------------------------------------------
  server.registerTool(
    "import_stock_count",
    {
      title: "Import a stock count",
      description:
        `Set stock levels from a stock count, given as CSV text with the header line exactly "${CSV_HEADER.join(",")}" and one product per line (counted_qty is what is on the shelf now). Managers only. At most ${MAX_ROWS} rows and ${MAX_CSV_CHARS} characters. It runs in the background and answers at once with an import_id: check progress and failed rows (unknown SKU, bad number) with get_stock_count_status. Each counted product's stock becomes exactly the counted number.`,
      inputSchema: z.object({
        csv: z.string().min(1).max(MAX_CSV_CHARS).describe(`CSV text starting with the header line ${CSV_HEADER.join(",")}.`),
      }),
      outputSchema: z.object({ import_id: z.string(), rows: z.number(), batches: z.number() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ csv }) => {
      if (tenant.role !== IMPORT_ROLE) return MANAGER_ONLY("import a stock count");
      try {
        const rows = readImportCsv(csv);
        const started = await startImport(env, tenant, rows);
        const text = `Stock count import started: ${rows.length} rows in ${started.batches} batches (import ${started.importId}). Check it with get_stock_count_status.`;
        return { content: [{ type: "text", text }], structuredContent: { import_id: started.importId, rows: rows.length, batches: started.batches } };
      } catch (err) {
        if (err instanceof ImportQueueError) {
          console.error(`org:${tenant.orgId} request:${tenant.requestId} import:${err.importId} queue send failed`);
          return toolError(`${err.message} (import ${err.importId} is marked refused.)`);
        }
        return failure(err, tenant);
      }
    },
  );

  server.registerTool(
    "get_stock_count_status",
    {
      title: "Stock count import status",
      description: "Show the progress of the user's own stock count imports (the latest five, or one by import_id): rows done, rows failed with the reason for each (first 20), and whether it finished or was stopped.",
      inputSchema: z.object({ import_id: z.uuid().optional().describe("One import's id. Leave out for the latest five.") }),
      outputSchema: z.object({
        imports: z.array(
          z.object({
            import_id: z.string(),
            status: z.string(),
            total_rows: z.number(),
            rows_done: z.number(),
            rows_failed: z.number(),
            finished: z.boolean(),
            refused_reason: z.string().nullable(),
            created_at: z.string(),
            failures: z.array(z.object({ row: z.number(), reason: z.string() })),
            failures_not_shown: z.number(),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ import_id }) => {
      try {
        const imports = await forTenant(env, tenant, (db) => importStatus(db, tenant.orgId, tenant.userId, import_id));
        const text = imports.length
          ? imports
              .map((i) => `- ${i.import_id}: ${i.status}, ${i.rows_done} done, ${i.rows_failed} failed of ${i.total_rows}` + (i.refused_reason ? ` (${i.refused_reason})` : "") + i.failures.map((f) => `\n    row ${f.row}: ${f.reason}`).join(""))
              .join("\n")
          : "No stock count imports found for you.";
        return { content: [{ type: "text", text }], structuredContent: { imports } };
      } catch (err) {
        return failure(err, tenant);
      }
    },
  );

  // -------------------------------------------------------------------
  // Company: settings, members (from step 7, renamed for managers/staff)
  // -------------------------------------------------------------------
  const settingsShape = z.object({ currency: z.string(), delivery_reminder_days: z.number() });

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description: "Show the current company's settings: currency (3-letter code) and how many days after approval a delivery is due before a reminder is recorded.",
      inputSchema: z.object({}),
      outputSchema: settingsShape,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const s = await forTenant(env, tenant, (db) => readSettings(db, tenant.orgId));
        return { content: [{ type: "text", text: `Currency ${s.currency}; delivery reminders every ${s.delivery_reminder_days} days.` }], structuredContent: s };
      } catch (err) {
        return failure(err, tenant);
      }
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description: "Change the company's currency or delivery reminder period. Managers only. Give only the fields to change. A new reminder period applies to orders created after the change.",
      inputSchema: z
        .object({
          currency: z.string().regex(/^[A-Z]{3}$/, "Use a 3-letter code in capitals, e.g. PKR, AED, USD.").optional().describe("3-letter currency code, e.g. PKR."),
          delivery_reminder_days: z.number().int().min(1).max(14).optional().describe("Days between delivery reminders, 1-14."),
        })
        .refine((v) => Object.values(v).some((x) => x !== undefined), "Give at least one setting to change."),
      outputSchema: settingsShape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (patch) => {
      if (!isManager) return MANAGER_ONLY("change settings");
      try {
        const s = await forTenant(env, tenant, (db) => saveSettings(db, tenant.orgId, tenant.userId, patch));
        return { content: [{ type: "text", text: `Saved. Currency ${s.currency}; delivery reminders every ${s.delivery_reminder_days} days.` }], structuredContent: s };
      } catch (err) {
        return failure(err, tenant);
      }
    },
  );

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List every company the signed-in user belongs to, with their role in each, and say which one this connection is for. A connection works for ONE company: to work in another, the user disconnects and reconnects this server and picks it. No tool can switch companies.",
      inputSchema: z.object({}),
      outputSchema: z.object({ companies: z.array(z.object({ id: z.string(), name: z.string(), role: z.string(), current: z.boolean() })) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const companies = await listMyCompanies(env, tenant);
      const text = companies.map((c) => `- ${c.name} (${c.role})${c.current ? "  <- this connection" : ""}`).join("\n");
      return { content: [{ type: "text", text }], structuredContent: { companies } };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description: "List the people in the current company with their email and role (admin = manager, member = staff). Managers only.",
      inputSchema: z.object({}),
      outputSchema: z.object({ members: z.array(z.object({ userId: z.string(), name: z.string(), email: z.string(), role: z.string() })) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      if (!isManager) return MANAGER_ONLY("list members");
      const { results } = await env.AUTH_DB.prepare(
        `SELECT u."id" AS userId, u."name" AS name, u."email" AS email, m."role" AS role
           FROM "member" m JOIN "user" u ON u."id" = m."userId"
          WHERE m."organizationId" = ?
          ORDER BY u."email"
          LIMIT 200`,
      )
        .bind(tenant.orgId)
        .all<{ userId: string; name: string; email: string; role: string }>();
      const text = results.map((m) => `- ${m.name} <${m.email}>: ${m.role}`).join("\n") || "No members found.";
      return { content: [{ type: "text", text }], structuredContent: { members: results } };
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invite a person, by email, to join the current company as staff (member) or manager (admin). Managers only. The server sends no email: give the returned accept_url to the manager, who shares it privately. The person signs in with that same email and accepts. Expires in 2 days.",
      inputSchema: z.object({
        email: z.email().max(200).describe("The invitee's email address."),
        role: z.enum(["member", "admin"]).default("member").describe("member (staff, default) or admin (manager)."),
      }),
      outputSchema: z.object({ invitation_id: z.string(), email: z.string(), role: z.enum(["admin", "member"]), expires_at: z.string(), accept_url: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ email, role }) => {
      try {
        const inv = await inviteMember(env, tenant, email, role);
        return { content: [{ type: "text", text: `Invited ${inv.email} as ${inv.role}. Share this link privately: ${inv.accept_url} (expires ${inv.expires_at}).` }], structuredContent: inv };
      } catch (err) {
        return failure(err, tenant);
      }
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove a person from the current company. Managers only, and not themselves. The user must confirm by typing the member's email: the server asks with a form or returns a summary and a confirmationToken; then call again with the same email plus confirmationToken and confirmWord (exactly what the user typed). The person loses access on their very next request, and their pending background work (imports, orders) is refused.",
      inputSchema: z.object({ email: z.email().max(200).describe("The email of the member to remove."), ...confirmationFields }),
      outputSchema: z.object({ email: z.string(), role: z.string(), removed: z.boolean(), ...confirmationOutput }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, confirmationToken, confirmWord }, ctx) => {
      try {
        const preview = await removeMember(env, tenant, email, false);
        const confirmed = await confirmBeforeActing({
          codec: confirmCodec,
          ctx,
          call: { tool: "remove_member", args: { email: preview.email } },
          word: preview.email,
          summary: `This will remove ${preview.email} (${preview.role}) from this company. They lose access on their next request.`,
          confirmationToken,
          confirmWord,
          previewOutput: { ...preview },
        });
        if (!confirmed.proceed) return confirmed.result as CallToolResult;
        const result = await removeMember(env, tenant, email, true);
        return { content: [{ type: "text", text: `Removed ${result.email} (${result.role}) from this company.` }], structuredContent: result };
      } catch (err) {
        return failure(err, tenant);
      }
    },
  );

  return server;
}
