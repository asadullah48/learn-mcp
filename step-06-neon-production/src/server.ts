import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { env } from "cloudflare:workers";
import { DatabaseNotConfigured, forTenant } from "./db";
import type { Identity } from "./identity";
import {
  answerQuestion,
  compareDesigns,
  COMPARISONS,
  createOrder,
  describeSchema,
  listOrders,
  QUESTION_HELP,
  QUESTIONS,
  salesSummary,
  SUMMARY_GROUPS,
  ToolInputError,
} from "./sales";

/**
 * Builds a brand-new MCP server for ONE request (see worker.ts).
 * Tool names, descriptions and schemas are prompts: the model never reads
 * our code, only these words, so they say exactly when to use each tool.
 *
 * Step 6: every tool reaches Neon through forTenant() (src/db.ts), which
 * sets the company for one transaction so row-level security applies. No tool
 * accepts SQL, a company id or a user id: the company is identity.orgId, from
 * the verified token.
 */

/** A tool error the model can read and act on, instead of a thrown exception. */
function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

/** Turns a database failure into a short, safe message (no rows, no SQL). */
function databaseError(err: unknown) {
  if (err instanceof ToolInputError) return toolError(err.message);
  if (err instanceof DatabaseNotConfigured) {
    return toolError("The sales database is not connected yet (the HYPERDRIVE binding is missing). Tell the user to set it up, then try again.");
  }
  console.error("database error:", err instanceof Error ? err.message : String(err));
  return toolError("The sales database could not answer right now. Try again in a moment.");
}

const row = z.record(z.string(), z.unknown());
const isoDate = z.iso.date();

export interface ServerOptions {
  /** The verified caller. Every tool scopes its data to this, never to tool input. */
  identity: Identity;
}

export function createServer(options: ServerOptions): McpServer {
  const { identity } = options;
  const server = new McpServer({ name: "learn-mcp-step-06", version: "1.0.0" });

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Show the tables of the sales database (customers, categories, products, orders, order_items) with their columns, primary keys, foreign keys and other constraints. Use this when the user asks how the data is organised, what a table holds, or why the design is normalized.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            table: z.string(),
            columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
            constraints: z.array(z.object({ name: z.string(), kind: z.string(), definition: z.string() })),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const tables = await forTenant(env, identity, (db) => describeSchema(db));
        const text = tables
          .map((t) => `${t.table}: ${t.columns.map((c) => c.name).join(", ")}\n  keys: ${t.constraints.filter((c) => c.kind !== "check").map((c) => c.definition).join("; ")}`)
          .join("\n");
        return { content: [{ type: "text", text }], structuredContent: { tables } };
      } catch (err) {
        return databaseError(err);
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer one of ten fixed sales questions for the user's company, from the normalized sales database. Pick the question that matches what the user asked: " +
        QUESTIONS.map((q) => `${q} (${QUESTION_HELP[q]})`).join("; ") +
        ". Optionally limit to a date range. Amounts are in the company's currency. If none of the ten fits, say so instead of guessing.",
      inputSchema: z.object({
        question: z.enum(QUESTIONS).describe("Which fixed question to answer."),
        from: isoDate.optional().describe("First order date to include, YYYY-MM-DD. Leave out for all dates."),
        to: isoDate.optional().describe("Last order date to include, YYYY-MM-DD. Leave out for all dates."),
        limit: z.number().int().min(1).max(20).default(5).describe("For ranked lists, how many rows to return (1-20). Default 5."),
      }),
      outputSchema: z.object({ question: z.string(), rows: z.array(row) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ question, from, to, limit }) => {
      if (from && to && from > to) return toolError("`from` must be on or before `to`.");
      try {
        const rows = await forTenant(env, identity, (db) => answerQuestion(db, identity.orgId, question, { from, to, limit }));
        const text =
          rows.length === 0
            ? `No data for ${question} in this period.`
            : `${question} (${rows.length} rows):\n` + rows.map((r) => "- " + Object.values(r).join(" | ")).join("\n");
        return { content: [{ type: "text", text }], structuredContent: { question, rows } };
      } catch (err) {
        return databaseError(err);
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the spreadsheet with the normalized design",
      description:
        "Run the same question against the old flat sales spreadsheet (staging.flat_sales) and the normalized tables, and list the anomalies the spreadsheet causes, such as a customer with two different cities or cells holding several products. Use this when the user asks why the spreadsheet was a problem or why normalization matters. Comparisons: revenue_by_city, customer_count, units_sold.",
      inputSchema: z.object({
        comparison: z.enum(COMPARISONS).describe("Which question to run on both designs."),
      }),
      outputSchema: z.object({
        comparison: z.string(),
        flat: z.array(row),
        normalized: z.array(row),
        anomalies: z.array(z.string()),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ comparison }) => {
      try {
        const result = await forTenant(env, identity, (db) => compareDesigns(db, identity.orgId, comparison));
        const text = [
          `Flat spreadsheet: ${JSON.stringify(result.flat)}`,
          `Normalized tables: ${JSON.stringify(result.normalized)}`,
          result.anomalies.length ? `Anomalies:\n- ${result.anomalies.join("\n- ")}` : "No anomalies found.",
        ].join("\n");
        return { content: [{ type: "text", text }], structuredContent: { comparison, ...result } };
      } catch (err) {
        return databaseError(err);
      }
    },
  );

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List the company's orders, newest first, with date, customer, city, number of lines and total. Use this when the user wants to see or browse orders. Filter by date range, part of a customer name, or part of a product name. Returns at most `limit` orders; if `nextCursor` is present, pass it back as `cursor` to get the next page.",
      inputSchema: z.object({
        from: isoDate.optional().describe("First order date to include, YYYY-MM-DD."),
        to: isoDate.optional().describe("Last order date to include, YYYY-MM-DD."),
        customer: z.string().trim().min(1).max(100).optional().describe("Part of the customer's name, e.g. 'Noor'."),
        product: z.string().trim().min(1).max(100).optional().describe("Part of a product name, e.g. 'Cold Box'."),
        limit: z.number().int().min(1).max(50).default(20).describe("Orders per page, 1-50. Default 20."),
        cursor: z.string().max(200).optional().describe("The nextCursor from the previous list_orders call."),
      }),
      outputSchema: z.object({
        orders: z.array(
          z.object({
            order_id: z.number(),
            order_ref: z.string(),
            order_date: z.string(),
            customer: z.string(),
            city: z.string(),
            lines: z.number(),
            total: z.number(),
          }),
        ),
        nextCursor: z.string().optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      if (args.from && args.to && args.from > args.to) return toolError("`from` must be on or before `to`.");
      try {
        const result = await forTenant(env, identity, (db) => listOrders(db, identity.orgId, args));
        const text =
          result.orders.length === 0
            ? "No orders match."
            : result.orders.map((o) => `- ${o.order_ref} ${o.order_date} ${o.customer} (${o.city}): ${o.total}`).join("\n") +
              (result.nextCursor ? `\nMore orders exist: call list_orders again with cursor "${result.nextCursor}".` : "");
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (err) {
        return databaseError(err);
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Sales summary",
      description:
        "Total sales for the company grouped by month, product or customer (at most 50 groups), optionally for a date range. Use this for overviews like 'sales by month this year' or 'which customers bought the most'.",
      inputSchema: z.object({
        group_by: z.enum(SUMMARY_GROUPS).describe("Group totals by month, product or customer."),
        from: isoDate.optional().describe("First order date to include, YYYY-MM-DD."),
        to: isoDate.optional().describe("Last order date to include, YYYY-MM-DD."),
      }),
      outputSchema: z.object({ group_by: z.string(), rows: z.array(row) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ group_by, from, to }) => {
      if (from && to && from > to) return toolError("`from` must be on or before `to`.");
      try {
        const rows = await forTenant(env, identity, (db) => salesSummary(db, identity.orgId, group_by, { from, to }));
        const text = rows.length === 0 ? "No sales in this period." : rows.map((r) => "- " + Object.values(r).join(" | ")).join("\n");
        return { content: [{ type: "text", text }], structuredContent: { group_by, rows } };
      } catch (err) {
        return databaseError(err);
      }
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new sales order for an existing customer, with one or more products and quantities. Each line is priced at the product's current list price. Use this only when the user clearly asks to create or record an order; confirm the customer and items with the user first if anything is unclear. The order and all its lines are saved together, or not at all.",
      inputSchema: z.object({
        customer: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .describe("The customer's name exactly as list_orders or get_sales_summary shows it, e.g. 'Hassan Traders'."),
        city: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe("The customer's city. Only needed when two customers share the same name."),
        order_date: isoDate.optional().describe("Order date, YYYY-MM-DD. Default: today."),
        items: z
          .array(
            z.object({
              product: z.string().trim().min(1).max(200).describe("The exact product name."),
              quantity: z.number().int().min(1).max(10000).describe("How many units, 1-10000."),
            }),
          )
          .min(1)
          .max(20)
          .refine((items) => new Set(items.map((i) => i.product)).size === items.length, "List each product once.")
          .describe("1-20 order lines, each product at most once."),
      }),
      outputSchema: z.object({
        order_ref: z.string(),
        order_date: z.string(),
        customer: z.string(),
        lines: z.array(z.object({ product: z.string(), quantity: z.number(), unit_price: z.number(), amount: z.number() })),
        total: z.number(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer, city, order_date, items }) => {
      try {
        const order = await forTenant(env, identity, (db) =>
          createOrder(db, identity.orgId, { customerName: customer, customerCity: city, orderDate: order_date, items }),
        );
        const text = `Created order ${order.order_ref} for ${order.customer} on ${order.order_date}: ${order.lines.length} lines, total ${order.total}.`;
        return { content: [{ type: "text", text }], structuredContent: order };
      } catch (err) {
        return databaseError(err);
      }
    },
  );

  // ---------------------------------------------------------------------
  // Admin-only tool from step 4, unchanged: shows a role check at work.
  // ---------------------------------------------------------------------
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the user's current company with their email and role (admin or member). Only company admins may use this; for anyone else it returns a 403 error.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(z.object({ userId: z.string(), name: z.string(), email: z.string(), role: z.string() })),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      if (identity.role !== "admin") {
        return toolError("403 Forbidden: only company admins can list members. Ask an admin of your company if you need this list.");
      }
      const { results } = await env.AUTH_DB.prepare(
        `SELECT u."id" AS userId, u."name" AS name, u."email" AS email, m."role" AS role
           FROM "member" m JOIN "user" u ON u."id" = m."userId"
          WHERE m."organizationId" = ?
          ORDER BY u."email"
          LIMIT 200`,
      )
        .bind(identity.orgId)
        .all<{ userId: string; name: string; email: string; role: string }>();
      const text = results.map((m) => `- ${m.name} <${m.email}>: ${m.role}`).join("\n") || "No members found.";
      return { content: [{ type: "text", text }], structuredContent: { members: results } };
    },
  );

  return server;
}
