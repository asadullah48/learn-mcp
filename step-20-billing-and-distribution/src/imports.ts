import type { Client } from "pg";
import { backgroundTenant, isEnvelope, UUID } from "./background";
import { overPlanReason } from "./billing";
import { forTenant } from "./db";
import { currentRole } from "./identity";
import { withSpan } from "./observability";
import { createOrder, ToolInputError } from "./sales";
import { tenantEnvelope, type TenantContext, type TenantEnvelope } from "./tenant";

/**
 * Step 12: bulk order imports in the background, with Cloudflare Queues.
 *
 *   bulk_import_orders (the PRODUCER, inside a tool call)
 *     checks the CSV, records an `imports` row, splits the rows into batches
 *     of 50 and sends one queue message per batch, then answers at once.
 *   the queue CONSUMER (Worker `queue()` handler, later, maybe retried)
 *     for each message: re-checks the tenant envelope and the user's CURRENT
 *     role, then writes each row in the company's own database, recording
 *     each row's outcome in `import_rows`.
 *   the dead-letter CONSUMER
 *     marks the rows of a message that ran out of retries as failed, so the
 *     import still finishes instead of waiting forever.
 *
 * Delivery is AT LEAST ONCE: a message can arrive twice. The primary key of
 * import_rows (company, import, row number) makes a repeat a no-op.
 */

export const CSV_HEADER = ["order_date", "customer", "city", "product", "quantity"] as const;
export const MAX_CSV_CHARS = 100_000; // the CSV passes through the model's context, so keep it small
export const MAX_ROWS = 2000;
export const BATCH_SIZE = 50;
/** Who may import: bulk writes are riskier than one order, so admins only. */
export const IMPORT_ROLE = "admin";

export interface ImportRow {
  n: number; // row number in the CSV, 1 = first data row
  order_date: string;
  customer: string;
  city: string;
  product: string;
  quantity: number;
}

/** One queue message: a batch of rows, wrapped in the tenant envelope. */
export interface ImportMessage {
  envelope: TenantEnvelope;
  importId: string;
  rows: ImportRow[];
}

export class CsvError extends ToolInputError {}

/** A small CSV reader: commas, double-quoted fields with "" for a quote, \n or \r\n. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (quoted) throw new CsvError("A quoted field is not closed. Check the double quotes in the CSV.");
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((f) => f.trim() !== ""));
}

/**
 * Checks the header and sizes, and turns each line into a row. Problems with
 * single rows (a bad date, a quantity of 0) are NOT errors here: the consumer
 * records them per row, so one bad line doesn't stop the whole import.
 */
export function readImportCsv(text: string): ImportRow[] {
  if (text.length > MAX_CSV_CHARS) throw new CsvError(`The CSV has ${text.length} characters; the limit is ${MAX_CSV_CHARS}. Split it into smaller files.`);
  const [header, ...lines] = parseCsv(text.replace(/^﻿/, ""));
  const got = (header ?? []).map((h) => h.trim().toLowerCase());
  if (got.join(",") !== CSV_HEADER.join(",")) {
    throw new CsvError(`The first line must be exactly: ${CSV_HEADER.join(",")} (got: ${got.join(",") || "nothing"}).`);
  }
  if (lines.length === 0) throw new CsvError("The CSV has a header but no rows.");
  if (lines.length > MAX_ROWS) throw new CsvError(`The CSV has ${lines.length} rows; the limit is ${MAX_ROWS}. Split it into smaller files.`);
  return lines.map((f, i) => ({
    n: i + 1,
    order_date: (f[0] ?? "").trim(),
    customer: (f[1] ?? "").trim(),
    city: (f[2] ?? "").trim(),
    product: (f[3] ?? "").trim(),
    quantity: Number((f[4] ?? "").trim()),
  }));
}

/** Why a row can't become an order, before any database call; null when it looks fine. */
export function rowProblem(r: ImportRow): string | null {
  // A round trip catches dates like 2026-04-31, which Date.parse quietly rolls over.
  const day = new Date(`${r.order_date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(r.order_date) || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== r.order_date) return `order_date "${r.order_date}" is not a date like 2026-03-31`;
  if (!r.customer || r.customer.length > 200) return "customer is empty or longer than 200 characters";
  if (r.city.length > 100) return "city is longer than 100 characters";
  if (!r.product || r.product.length > 200) return "product is empty or longer than 200 characters";
  if (!Number.isInteger(r.quantity) || r.quantity < 1 || r.quantity > 10000) return "quantity must be a whole number from 1 to 10000";
  return null;
}

export function batches(rows: ImportRow[]): ImportRow[][] {
  const out: ImportRow[][] = [];
  for (let i = 0; i < rows.length; i += BATCH_SIZE) out.push(rows.slice(i, i + BATCH_SIZE));
  return out;
}

/** Producer side, inside the tool call: records the import and queues its batches. */
export async function startImport(env: Env, tenant: TenantContext, rows: ImportRow[]): Promise<{ importId: string; batches: number }> {
  const importId = crypto.randomUUID();
  await forTenant(env, tenant, (db) =>
    db.query(`insert into imports (org_id, import_id, started_by, total_rows) values ($1, $2, $3, $4)`, [tenant.orgId, importId, tenant.userId, rows.length]),
  );
  const envelope = tenantEnvelope(tenant);
  const parts = batches(rows);
  // One sendBatch call holds at most 100 messages; 2000 rows / 50 = 40.
  await withSpan(
    "queue.import_send",
    tenant,
    () => env.ORDER_IMPORTS.sendBatch(parts.map((p) => ({ body: { envelope, importId, rows: p } satisfies ImportMessage }))),
    { batches: parts.length },
  );
  return { importId, batches: parts.length };
}

// ---------------------------------------------------------------------------
// Consumer side
// ---------------------------------------------------------------------------


/** A message is untrusted input too: check its shape before using anything in it. */
export function isImportMessage(body: unknown): body is ImportMessage {
  const m = body as ImportMessage;
  return Boolean(
    m &&
      isEnvelope(m.envelope) &&
      UUID.test(m.importId) &&
      Array.isArray(m.rows) &&
      m.rows.length >= 1 &&
      m.rows.length <= BATCH_SIZE,
  );
}

/** Recomputes the import's counts from import_rows, and finishes it when every row is handled. Safe to repeat. */
async function refreshCounts(db: Client, orgId: string, importId: string): Promise<void> {
  await db.query(
    `update imports i
        set rows_done   = c.done,
            rows_failed = c.failed,
            status      = case when i.status = 'running' and c.done + c.failed >= i.total_rows then 'finished' else i.status end,
            finished_at = case when i.status = 'running' and c.done + c.failed >= i.total_rows then now() else i.finished_at end
       from (select count(*) filter (where outcome = 'done')::int as done,
                    count(*) filter (where outcome = 'failed')::int as failed
               from import_rows where org_id = $1 and import_id = $2) c
      where i.org_id = $1 and i.import_id = $2`,
    [orgId, importId],
  );
}

async function refuse(env: Env, tenant: TenantContext, importId: string, reason: string): Promise<void> {
  await forTenant(env, tenant, async (db) => {
    await db.query(
      `update imports set status = 'refused', refused_reason = $3, finished_at = now()
        where org_id = $1 and import_id = $2 and status = 'running'`,
      [tenant.orgId, importId, reason],
    );
  });
  console.warn(`org:${tenant.orgId} request:${tenant.requestId} import:${importId} refused: ${reason}`);
}

export type BatchOutcome = "written" | "refused" | "skipped" | "invalid";

/**
 * Handles ONE queue message. Throws only for errors worth retrying (the
 * database could not be reached); the caller then retries the message.
 */
export async function processImportMessage(env: Env, body: unknown): Promise<BatchOutcome> {
  if (!isImportMessage(body)) {
    console.error("import message with a bad shape was dropped");
    return "invalid"; // retrying can't fix it
  }
  const { envelope, importId, rows } = body;

  // AUTHORITY AT RUN TIME: the person may have been removed or demoted since
  // they started the import. Read their role now, right before writing.
  const role = await currentRole(env, envelope.orgId, envelope.userId);
  const tenant = backgroundTenant(env, envelope, role ?? "member");

  return withSpan("queue.import_consume", tenant, async () => {

  // The import must exist IN THE ENVELOPE'S COMPANY, have been started by this
  // user, and still be running. Row-level security plus org_id = $1 means a
  // message naming another company's import finds nothing.
  const found = await forTenant(env, tenant, async (db) => {
    const { rows: r } = await db.query<{ status: string; started_by: string }>(
      `select status, started_by from imports where org_id = $1 and import_id = $2`,
      [tenant.orgId, importId],
    );
    return r[0];
  });
  if (!found || found.started_by !== envelope.userId) {
    console.error(`org:${envelope.orgId} request:${envelope.requestId} import:${importId} not found for this company and user; message dropped`);
    return "invalid";
  }
  if (found.status !== "running") return "skipped"; // refused or finished already: nothing more to write

  if (role === null) {
    await refuse(env, tenant, importId, "The user who started this import is no longer a member of the company, so the remaining rows were not imported.");
    return "refused";
  }
  if (role !== IMPORT_ROLE) {
    await refuse(env, tenant, importId, "The user who started this import is no longer a company admin, so the remaining rows were not imported.");
    return "refused";
  }
  // Step 20: a cancelled plan stops queued work (check only; nothing is counted).
  const overPlan = await overPlanReason(env, tenant);
  if (overPlan) {
    await refuse(env, tenant, importId, `${overPlan} The remaining rows were not imported.`);
    return "refused";
  }

  await forTenant(env, tenant, async (db) => {
    for (const row of rows) {
      // Each row in its own savepoint: a bad row is rolled back alone.
      await db.query("savepoint import_row");
      try {
        // Claim the row first. If it is already there (a retried message),
        // skip it: this is what makes the consumer idempotent.
        const claimed = await db.query(
          `insert into import_rows (org_id, import_id, row_number, outcome) values ($1, $2, $3, 'done')
           on conflict do nothing returning row_number`,
          [tenant.orgId, importId, row.n],
        );
        if (claimed.rowCount === 0) {
          await db.query("release savepoint import_row");
          continue;
        }
        const problem = rowProblem(row);
        if (problem) throw new ToolInputError(problem);
        const order = await createOrder(db, tenant.orgId, {
          customerName: row.customer,
          customerCity: row.city || undefined,
          orderDate: row.order_date,
          items: [{ product: row.product, quantity: row.quantity }],
          orderRef: `IMP-${importId.slice(0, 8).toUpperCase()}-${row.n}`,
        }, { events: false }); // step 15: imported history fires no events
        await db.query(`update import_rows set order_ref = $4 where org_id = $1 and import_id = $2 and row_number = $3`, [
          tenant.orgId,
          importId,
          row.n,
          order.order_ref,
        ]);
        await db.query("release savepoint import_row");
      } catch (err) {
        await db.query("rollback to savepoint import_row");
        // A data problem (unknown customer, bad quantity) fails THIS row and
        // is recorded; retrying would give the same answer. Anything else is
        // thrown, so the whole message is retried later.
        if (!(err instanceof ToolInputError)) throw err;
        await db.query(
          `insert into import_rows (org_id, import_id, row_number, outcome, reason) values ($1, $2, $3, 'failed', $4)
           on conflict do nothing`,
          [tenant.orgId, importId, row.n, err.message.slice(0, 500)],
        );
        await db.query("release savepoint import_row");
      }
    }
    await refreshCounts(db, tenant.orgId, importId);
  });
  return "written";
  });
}

/**
 * The dead-letter consumer: this message failed every retry. Mark its rows
 * that were never handled as failed, so the import can finish. It writes only
 * the import's own bookkeeping, never orders, in the envelope's company.
 */
export async function processDeadLetter(env: Env, body: unknown): Promise<void> {
  if (!isImportMessage(body)) return;
  const { envelope, importId, rows } = body;
  const tenant = backgroundTenant(env, envelope, "member");
  await forTenant(env, tenant, async (db) => {
    for (const row of rows) {
      await db.query(
        `insert into import_rows (org_id, import_id, row_number, outcome, reason)
         select $1, $2, $3, 'failed', $4
          where exists (select 1 from imports where org_id = $1 and import_id = $2)
         on conflict do nothing`,
        [tenant.orgId, importId, row.n, "This row could not be processed after several retries (a temporary server problem). Import it again."],
      );
    }
    await refreshCounts(db, tenant.orgId, importId);
  });
  console.warn(`org:${envelope.orgId} request:${envelope.requestId} import:${importId} ${rows.length} rows dead-lettered`);
}

export interface ImportStatus {
  import_id: string;
  status: string;
  total_rows: number;
  rows_done: number;
  rows_failed: number;
  finished: boolean;
  refused_reason: string | null;
  created_at: string;
  /** At most 20 failed rows, so the answer stays small; failures_not_shown counts the rest. */
  failures: Array<{ row: number; reason: string }>;
  failures_not_shown: number;
}

/** Status of one import, or the caller's 5 latest, ONLY among the caller's own imports in their company. */
export async function importStatus(db: Client, orgId: string, userId: string, importId?: string): Promise<ImportStatus[]> {
  const { rows } = await db.query<Omit<ImportStatus, "failures" | "failures_not_shown" | "finished">>(
    `select import_id::text as import_id, status, total_rows, rows_done, rows_failed, refused_reason,
            to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as created_at
       from imports
      where org_id = $1 and started_by = $2 and ($3::uuid is null or import_id = $3::uuid)
      order by created_at desc limit 5`,
    [orgId, userId, importId ?? null],
  );
  const out: ImportStatus[] = [];
  for (const r of rows) {
    const failures = await db.query<{ row: number; reason: string }>(
      `select row_number as row, reason from import_rows
        where org_id = $1 and import_id = $2 and outcome = 'failed' order by row_number limit 20`,
      [orgId, r.import_id],
    );
    out.push({ ...r, finished: r.status !== "running", failures: failures.rows, failures_not_shown: Math.max(0, r.rows_failed - failures.rows.length) });
  }
  return out;
}
