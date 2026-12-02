import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { env } from "cloudflare:workers";
import { DatabaseNotConfigured, withDb } from "./db";
import type { Identity } from "./identity";
import {
  answerQuestion,
  compareDesigns,
  COMPARISONS,
  describeSchema,
  QUESTION_HELP,
  QUESTIONS,
} from "./sales";

/**
 * Builds a brand-new MCP server for ONE request (see worker.ts).
 * Tool names, descriptions and schemas are prompts: the model never reads
 * our code, only these words, so they say exactly when to use each tool.
 *
 * Step 5: the KV notes tools are gone. The server now answers questions from
 * the sales database in Neon, with three READ-ONLY tools. None of them accepts
 * SQL, a company id or a user id: the company is identity.orgId, from the
 * verified token.
 */

/** A tool error the model can read and act on, instead of a thrown exception. */
function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

/** Turns a database failure into a short, safe message (no rows, no SQL). */
function databaseError(err: unknown) {
  if (err instanceof DatabaseNotConfigured) {
    return toolError("The sales database is not connected yet (DATABASE_URL is missing). Tell the user to set it, then try again.");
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
  const server = new McpServer({ name: "learn-mcp-step-05", version: "1.0.0" });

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
        const tables = await withDb(env, (db) => describeSchema(db));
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
        const rows = await withDb(env, (db) => answerQuestion(db, identity.orgId, question, { from, to, limit }));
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
        const result = await withDb(env, (db) => compareDesigns(db, identity.orgId, comparison));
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
