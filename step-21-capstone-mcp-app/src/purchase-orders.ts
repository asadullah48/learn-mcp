import type { Client } from "pg";
import { backgroundTenant, isEnvelope, UUID } from "./background";
import { forTenant } from "./db";
import { currentRole } from "./identity";
import { ToolInputError } from "./inventory";
import { withSpan } from "./observability";
import { readSettings } from "./settings";
import { tenantEnvelope, type TenantContext, type TenantEnvelope } from "./tenant";

/**
 * Purchase orders, approved and tracked by a Cloudflare Workflow (the extra
 * "multi-step job with waiting").
 *
 *   create_purchase_order   staff or manager: saves the order (pending_approval)
 *                           and starts ONE PurchaseOrderWorkflow instance.
 *   PurchaseOrderWorkflow   (src/po-workflow.ts) runs these durable steps:
 *     1. check the order     it exists in the envelope's company, was created
 *                            by the envelope's user, who is still a member
 *     2. wait for decision   step.waitForEvent, up to 7 days, using no CPU
 *     3. apply decision      re-checks the decider is a manager NOW, then
 *                            approves or rejects
 *     4. wait for delivery   one wait per reminder period; each timeout records
 *                            a reminder on the order (shown in the app)
 *     5. receive             re-checks the receiver is still a member NOW,
 *                            then adds the stock (one receipt per line)
 *
 * Every write is guarded by the status it expects, and receipts carry the
 * order's reference under a unique key, so a retried step changes nothing.
 * Reminders appear in the app (list_purchase_orders, the dashboard); this
 * app sends no email or message to the supplier.
 */

export const DECISION_EVENT = "po-decision";
export const DELIVERY_EVENT = "po-delivery";
export const DECISION_TIMEOUT = "7 days";
/** After this many reminders with no delivery, the order is marked expired. */
export const MAX_REMINDERS = 5;
/** How many wrong-person events a wait accepts before it stops listening. */
export const MAX_REFUSED_EVENTS = 5;
export const MAX_LINES = 50;
export const STEP_RETRIES = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "2 minutes" } as const;

export interface PoParams {
  envelope: TenantEnvelope;
  runId: string;
  poRef: string;
}

export interface DecisionPayload {
  decision: "approve" | "reject";
  userId: string;
  requestId: string;
  note: string | null;
}

export interface DeliveryPayload {
  userId: string;
  requestId: string;
}

const PO_REF = /^PO-[0-9]{4,10}$/;

export function isPoParams(p: unknown): p is PoParams {
  const v = p as PoParams;
  return Boolean(v && isEnvelope(v.envelope) && UUID.test(v.runId) && typeof v.poRef === "string" && PO_REF.test(v.poRef));
}

export function isDecision(p: unknown): p is DecisionPayload {
  const v = p as DecisionPayload;
  return Boolean(
    v &&
      (v.decision === "approve" || v.decision === "reject") &&
      typeof v.userId === "string" &&
      v.userId.length <= 64 &&
      typeof v.requestId === "string" &&
      (v.note === null || (typeof v.note === "string" && v.note.length <= 500)),
  );
}

export function isDelivery(p: unknown): p is DeliveryPayload {
  const v = p as DeliveryPayload;
  return Boolean(v && typeof v.userId === "string" && v.userId.length <= 64 && typeof v.requestId === "string");
}

export interface PurchaseOrder {
  po_ref: string;
  supplier: string;
  supplier_email: string | null;
  status: string;
  note: string | null;
  created_by: string;
  created_at: string;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  received_at: string | null;
  reminders_sent: number;
  status_reason: string | null;
  currency: string;
  total: number;
  lines: { sku: string; name: string; quantity: number; unit_cost: number; line_total: number }[];
}

const iso = (col: string) => `to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

// ---------------------------------------------------------------------------
// Tool side (inside a request, with a verified tenant)
// ---------------------------------------------------------------------------

/** Reads one purchase order with its lines, or null. */
export async function readPurchaseOrder(db: Client, orgId: string, poRef: string): Promise<PurchaseOrder | null> {
  const { rows } = await db.query<Omit<PurchaseOrder, "lines" | "total" | "currency"> & { po_id: string }>(
    `select o.po_id::text as po_id, o.po_ref, s.name as supplier, s.email as supplier_email, o.status, o.note,
            o.created_by, ${iso("o.created_at")} as created_at, o.decided_by, ${iso("o.decided_at")} as decided_at,
            o.decision_note, ${iso("o.received_at")} as received_at, o.reminders_sent, o.status_reason
       from purchase_orders o
       join suppliers s on s.org_id = $1 and s.supplier_id = o.supplier_id
      where o.org_id = $1 and o.po_ref = $2`,
    [orgId, poRef.toUpperCase()],
  );
  const head = rows[0];
  if (!head) return null;
  const { rows: lines } = await db.query<{ sku: string; name: string; quantity: number; unit_cost: number }>(
    `select p.sku, p.name, l.quantity, l.unit_cost::float8 as unit_cost
       from purchase_order_lines l
       join products p on p.org_id = $1 and p.product_id = l.product_id
      where l.org_id = $1 and l.po_id = $2::bigint
      order by p.name`,
    [orgId, head.po_id],
  );
  const { currency } = await readSettings(db, orgId);
  const withTotals = lines.map((l) => ({ ...l, line_total: Math.round(l.quantity * l.unit_cost * 100) / 100 }));
  const { po_id: _skip, ...rest } = head;
  return {
    ...rest,
    currency,
    total: Math.round(withTotals.reduce((s, l) => s + l.line_total, 0) * 100) / 100,
    lines: withTotals,
  };
}

export async function getPurchaseOrder(db: Client, orgId: string, poRef: string): Promise<PurchaseOrder> {
  const po = await readPurchaseOrder(db, orgId, poRef);
  if (!po) throw new ToolInputError(`No purchase order ${poRef}. Use list_purchase_orders to see the references.`);
  return po;
}

export const PO_STATUSES = ["pending_approval", "approved", "received", "rejected", "expired"] as const;

export interface PurchaseOrderSummary {
  po_ref: string;
  supplier: string;
  status: string;
  lines: number;
  total: number;
  created_at: string;
  reminders_sent: number;
}

export async function listPurchaseOrders(db: Client, orgId: string, status: string | null, limit: number): Promise<PurchaseOrderSummary[]> {
  const { rows } = await db.query<PurchaseOrderSummary>(
    `select o.po_ref, s.name as supplier, o.status, ${iso("o.created_at")} as created_at, o.reminders_sent,
            (select count(*) from purchase_order_lines l where l.org_id = $1 and l.po_id = o.po_id)::int as lines,
            coalesce((select sum(l.quantity * l.unit_cost) from purchase_order_lines l
                       where l.org_id = $1 and l.po_id = o.po_id), 0)::float8 as total
       from purchase_orders o
       join suppliers s on s.org_id = $1 and s.supplier_id = o.supplier_id
      where o.org_id = $1 and ($2::text is null or o.status = $2)
      order by o.po_id desc
      limit $3`,
    [orgId, status, limit],
  );
  return rows;
}

export interface NewPurchaseOrder {
  supplier: string;
  lines: { sku: string; quantity: number }[];
  note?: string;
}

/**
 * Saves a purchase order in one transaction: the header and every line, or
 * nothing. Prices come from each product's current unit cost, never from
 * the model. The reference is the company's next number (PO-0001, ...),
 * counted per company, so it reveals nothing about other companies.
 */
export async function insertPurchaseOrder(db: Client, orgId: string, userId: string, runId: string, po: NewPurchaseOrder): Promise<string> {
  const skus = po.lines.map((l) => l.sku.toLowerCase());
  if (new Set(skus).size !== skus.length) throw new ToolInputError("Each SKU may appear only once on an order. Add the quantities together.");
  const { rows: sup } = await db.query<{ supplier_id: string }>(
    `select supplier_id::text as supplier_id from suppliers where org_id = $1 and lower(name) = lower($2)`,
    [orgId, po.supplier],
  );
  if (!sup[0]) throw new ToolInputError(`No supplier named "${po.supplier}". Use list_suppliers to see the names.`);
  const { rows: products } = await db.query<{ product_id: string; sku: string; unit_cost: string }>(
    `select product_id::text as product_id, sku, unit_cost::text as unit_cost
       from products where org_id = $1 and lower(sku) = any($2::text[])`,
    [orgId, skus],
  );
  const missing = po.lines.filter((l) => !products.some((p) => p.sku.toLowerCase() === l.sku.toLowerCase()));
  if (missing.length) throw new ToolInputError(`Unknown SKU: ${missing.map((m) => m.sku).join(", ")}. Use list_stock to see the SKUs.`);

  // One order number at a time per company (released at commit).
  await db.query(`select pg_advisory_xact_lock(hashtext('po:' || $1))`, [orgId]);
  const { rows: next } = await db.query<{ n: number }>(
    `select coalesce(max(substring(po_ref from 4)::int), 0)::int + 1 as n from purchase_orders where org_id = $1`,
    [orgId],
  );
  const poRef = `PO-${String(next[0].n).padStart(4, "0")}`;
  const { rows: head } = await db.query<{ po_id: string }>(
    `insert into purchase_orders (org_id, po_ref, supplier_id, note, run_id, created_by)
     values ($1, $2, $3::bigint, $4, $5, $6) returning po_id::text as po_id`,
    [orgId, poRef, sup[0].supplier_id, po.note ?? null, runId, userId],
  );
  for (const line of po.lines) {
    const p = products.find((x) => x.sku.toLowerCase() === line.sku.toLowerCase())!;
    await db.query(
      `insert into purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost) values ($1, $2::bigint, $3::bigint, $4, $5::numeric)`,
      [orgId, head[0].po_id, p.product_id, line.quantity, p.unit_cost],
    );
  }
  return poRef;
}

/** Saves the order, then starts its Workflow. The order's run_id is the instance id. */
export async function startPurchaseOrder(env: Env, tenant: TenantContext, po: NewPurchaseOrder): Promise<PurchaseOrder> {
  const runId = crypto.randomUUID();
  const poRef = await forTenant(env, tenant, (db) => insertPurchaseOrder(db, tenant.orgId, tenant.userId, runId, po));
  const params: PoParams = { envelope: tenantEnvelope(tenant), runId, poRef };
  try {
    await withSpan("workflow.start", tenant, () => env.PO_WORKFLOW.create({ id: runId, params }));
  } catch (err) {
    await forTenant(env, tenant, (db) =>
      db.query(
        `update purchase_orders set status = 'expired', status_reason = $3 where org_id = $1 and po_ref = $2 and status = 'pending_approval'`,
        [tenant.orgId, poRef, "The approval process could not be started. Create the order again."],
      ),
    );
    throw err;
  }
  return forTenant(env, tenant, (db) => getPurchaseOrder(db, tenant.orgId, poRef));
}

/** The run id of an order in the caller's company with the given status, or a readable error. */
async function runIdFor(env: Env, tenant: TenantContext, poRef: string, expected: string, action: string): Promise<string> {
  const row = await forTenant(env, tenant, async (db) => {
    const { rows } = await db.query<{ run_id: string; status: string }>(
      `select run_id::text as run_id, status from purchase_orders where org_id = $1 and po_ref = $2`,
      [tenant.orgId, poRef.toUpperCase()],
    );
    return rows[0];
  });
  if (!row) throw new ToolInputError(`No purchase order ${poRef}. Use list_purchase_orders to see the references.`);
  if (row.status !== expected) throw new ToolInputError(`${poRef.toUpperCase()} is ${row.status.replace("_", " ")}, so it can't be ${action}.`);
  return row.run_id;
}

/** Sends a manager's decision to the order's Workflow, which re-checks and applies it. */
export async function sendDecision(env: Env, tenant: TenantContext, poRef: string, decision: "approve" | "reject", note?: string): Promise<void> {
  const runId = await runIdFor(env, tenant, poRef, "pending_approval", decision === "approve" ? "approved" : "rejected");
  const payload: DecisionPayload = { decision, userId: tenant.userId, requestId: tenant.requestId, note: note ?? null };
  await withSpan("workflow.event", tenant, async () => (await env.PO_WORKFLOW.get(runId)).sendEvent({ type: DECISION_EVENT, payload }));
}

/** Tells the order's Workflow the goods arrived; it re-checks the person and adds the stock. */
export async function sendDelivery(env: Env, tenant: TenantContext, poRef: string): Promise<void> {
  const runId = await runIdFor(env, tenant, poRef, "approved", "received");
  const payload: DeliveryPayload = { userId: tenant.userId, requestId: tenant.requestId };
  await withSpan("workflow.event", tenant, async () => (await env.PO_WORKFLOW.get(runId)).sendEvent({ type: DELIVERY_EVENT, payload }));
}

// ---------------------------------------------------------------------------
// Workflow side (no token: only the envelope, and roles read from D1 NOW)
// ---------------------------------------------------------------------------

export type CheckOutcome = { ok: true; reminderDays: number } | { ok: false; status: "invalid" | "refused" };

async function setStatus(env: Env, p: PoParams, from: string, to: string, reason: string | null, extra = ""): Promise<boolean> {
  const tenant = backgroundTenant(p.envelope, "member");
  return forTenant(env, tenant, async (db) => {
    const res = await db.query(
      `update purchase_orders set status = $4, status_reason = $5 ${extra}
        where org_id = $1 and po_ref = $2 and run_id = $3 and status = $6`,
      [tenant.orgId, p.poRef, p.runId, to, reason, from],
    );
    return (res.rowCount ?? 0) > 0;
  });
}

/** Step 1. Is this a real order of this company and user, and are they still a member? */
export async function checkOrder(env: Env, p: PoParams): Promise<CheckOutcome> {
  const role = await currentRole(env, p.envelope.orgId, p.envelope.userId);
  const tenant = backgroundTenant(p.envelope, role ?? "member");
  const found = await forTenant(env, tenant, async (db) => {
    const { rows } = await db.query<{ created_by: string; status: string }>(
      `select created_by, status from purchase_orders where org_id = $1 and po_ref = $2 and run_id = $3`,
      [tenant.orgId, p.poRef, p.runId],
    );
    const settings = await readSettings(db, tenant.orgId);
    return rows[0] ? { ...rows[0], reminderDays: settings.delivery_reminder_days } : undefined;
  });
  // Forged params (another company, user or order) find no matching row.
  if (!found || found.created_by !== p.envelope.userId) {
    console.error(`org:${p.envelope.orgId} request:${p.envelope.requestId} po:${p.poRef} not found for this company and user; run stopped`);
    return { ok: false, status: "invalid" };
  }
  if (role === null) {
    await setStatus(env, p, "pending_approval", "rejected", "The person who created this order is no longer a member of the company, so it was cancelled.");
    return { ok: false, status: "refused" };
  }
  return { ok: true, reminderDays: found.reminderDays };
}

export type DecisionOutcome = "approved" | "rejected" | "ignored";

/**
 * Step 3. The decision arrived, maybe days later. The decider must be a
 * manager (company admin) RIGHT NOW, not when they pressed the button: a
 * manager demoted or removed since then is ignored and the order keeps
 * waiting for a real manager.
 */
export async function applyDecision(env: Env, p: PoParams, d: DecisionPayload): Promise<DecisionOutcome> {
  const role = await currentRole(env, p.envelope.orgId, d.userId);
  if (role !== "admin") {
    console.warn(`org:${p.envelope.orgId} request:${d.requestId} po:${p.poRef} decision ignored: the decider is not a manager now`);
    return "ignored";
  }
  const extra = ", decided_by = $7, decided_at = now(), decision_note = $8";
  const tenant = backgroundTenant(p.envelope, "member");
  const changed = await forTenant(env, tenant, async (db) => {
    const res = await db.query(
      `update purchase_orders set status = $4, status_reason = $5 ${extra}
        where org_id = $1 and po_ref = $2 and run_id = $3 and status = $6`,
      [tenant.orgId, p.poRef, p.runId, d.decision === "approve" ? "approved" : "rejected", null, "pending_approval", d.userId, d.note],
    );
    return (res.rowCount ?? 0) > 0;
  });
  if (!changed) return "ignored";
  return d.decision === "approve" ? "approved" : "rejected";
}

/** No decision in time: the order expires. */
export async function expireUndecided(env: Env, p: PoParams): Promise<void> {
  await setStatus(env, p, "pending_approval", "expired", `No manager approved this order within ${DECISION_TIMEOUT}. Create it again if it is still needed.`);
}

/** A delivery wait timed out: record a reminder on the order (shown in the app). */
export async function recordReminder(env: Env, p: PoParams, n: number): Promise<void> {
  const tenant = backgroundTenant(p.envelope, "member");
  await forTenant(env, tenant, (db) =>
    db.query(
      `update purchase_orders set reminders_sent = $4, last_reminder_at = now(),
              status_reason = $5
        where org_id = $1 and po_ref = $2 and run_id = $3 and status = 'approved' and reminders_sent < $4`,
      [tenant.orgId, p.poRef, p.runId, n, `Delivery is overdue: reminder ${n} of ${MAX_REMINDERS}. Chase the supplier, then confirm the delivery when it arrives.`],
    ),
  );
}

export async function expireUndelivered(env: Env, p: PoParams): Promise<void> {
  await setStatus(env, p, "approved", "expired", `No delivery was confirmed after ${MAX_REMINDERS} reminders, so the order was closed. Nothing was added to stock.`);
}

export type ReceiveOutcome = "received" | "ignored";

/**
 * Step 5. The goods arrived. Whoever confirmed it must STILL be a member of
 * the company now (staff or manager). Then every line becomes a receipt
 * movement with the order's reference, under a unique key, so a retry adds
 * nothing twice; and the order becomes received, guarded by its status.
 */
export async function receiveOrder(env: Env, p: PoParams, d: DeliveryPayload): Promise<ReceiveOutcome> {
  const role = await currentRole(env, p.envelope.orgId, d.userId);
  if (role === null) {
    console.warn(`org:${p.envelope.orgId} request:${d.requestId} po:${p.poRef} delivery ignored: the person is no longer a member`);
    return "ignored";
  }
  const tenant = backgroundTenant(p.envelope, role);
  return forTenant(env, tenant, async (db) => {
    const { rows } = await db.query<{ po_id: string }>(
      `select po_id::text as po_id from purchase_orders where org_id = $1 and po_ref = $2 and run_id = $3 and status = 'approved' for update`,
      [tenant.orgId, p.poRef, p.runId],
    );
    if (!rows[0]) return "ignored";
    await db.query(
      `insert into stock_movements (org_id, product_id, quantity, reason, ref, created_by)
       select $1, l.product_id, l.quantity, 'receipt', $3, $4
         from purchase_order_lines l
        where l.org_id = $1 and l.po_id = $2::bigint
       on conflict (org_id, ref, product_id) do nothing`,
      [tenant.orgId, rows[0].po_id, p.poRef, d.userId],
    );
    await db.query(
      `update purchase_orders set status = 'received', received_by = $3, received_at = now(), status_reason = null
        where org_id = $1 and po_id = $2::bigint and status = 'approved'`,
      [tenant.orgId, rows[0].po_id, d.userId],
    );
    return "received";
  });
}
