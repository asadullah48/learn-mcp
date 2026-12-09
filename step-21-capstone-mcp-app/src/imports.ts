import type { Client } from "pg";
import { backgroundTenant, isEnvelope, UUID } from "./background";
import { forTenant } from "./db";
import { currentRole } from "./identity";
import { withSpan } from "./observability";
import { applyCount, ToolInputError } from "./inventory";
import { tenantEnvelope, type TenantContext, type TenantEnvelope } from "./tenant";

/**
 * Bulk stock counts in the background, with Cloudflare Queues (the extra
 * "background work").
 *
 *   import_stock_count (the PRODUCER, inside a tool call, managers only)
 *     checks the CSV, records a `stock_imports` row, splits the rows into
 *     batches of 50 and sends one queue message per batch, then answers at once.
 *   the queue CONSUMER (Worker `queue()` handler, later, maybe retried)
 *     for each message: re-checks the tenant envelope and the user's CURRENT
 *     role, then sets each counted product's stock, recording each row's
 *     outcome in `stock_import_rows`.
 *   the dead-letter CONSUMER
 *     marks the rows of a message that ran out of retries as failed, so the
 *     import still finishes instead of waiting forever.
 *
 * Delivery is AT LEAST ONCE: a message can arrive twice. Each row is claimed
 * in stock_import_rows first (primary key: company, import, row number), and
 * each count movement carries the import row as its ref, so a repeat is a no-op.
 */

export const CSV_HEADER = ["sku", "counted_qty"] as const;
export const MAX_CSV_CHARS = 60_000; // the CSV passes through the model's context, so keep it small
export const MAX_ROWS = 2000;
export const BATCH_SIZE = 50;
/** Who may import: a count overwrites stock levels, so managers (company admins) only. */
export const IMPORT_ROLE = "admin";

export interface ImportRow {
  n: number; // row number in the CSV, 1 = first data row
  sku: string;
  counted_qty: number;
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
 * single rows (an unknown SKU, a negative count) are NOT errors here: the consumer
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
    sku: (f[0] ?? "").trim(),
    counted_qty: Number((f[1] ?? "").trim()),
  }));
}

/** Why a row can't be applied, before any database call; null when it looks fine. */
export function rowProblem(r: ImportRow): string | null {
  if (!/^[A-Za-z0-9._-]{1,40}$/.test(r.sku)) return `sku "${r.sku.slice(0, 40)}" is empty or has characters a SKU can't have`;
  if (!Number.isInteger(r.counted_qty) || r.counted_qty < 0 || r.counted_qty > 1000000) return "counted_qty must be a whole number from 0 to 1000000";
  return null;
}

export function batches(rows: ImportRow[]): ImportRow[][] {
  const out: ImportRow[][] = [];
  for (let i = 0; i < rows.length; i += BATCH_SIZE) out.push(rows.slice(i, i + BATCH_SIZE));
  return out;
}

export const QUEUE_FAILED = "The rows could not be queued. Nothing was changed; please try the import again.";

/** Queueing failed: the import is already marked refused, so the tool can say so plainly. */
export class ImportQueueError extends Error {
  constructor(
    readonly importId: string,
    cause: unknown,
  ) {
    super(QUEUE_FAILED, { cause });
  }
}

/** Producer side, inside the tool call: records the import and queues its batches. */
export async function startImport(env: Env, tenant: TenantContext, rows: ImportRow[]): Promise<{ importId: string; batches: number }> {
  const importId = crypto.randomUUID();
  await forTenant(env, tenant, (db) =>
    db.query(`insert into stock_imports (org_id, import_id, started_by, total_rows) values ($1, $2, $3, $4)`, [tenant.orgId, importId, tenant.userId, rows.length]),
  );
  const envelope = tenantEnvelope(tenant);
  const parts = batches(rows);
  // One sendBatch call holds at most 100 messages; 2000 rows / 50 = 40.
  try {
    await withSpan(
      "queue.import_send",
      tenant,
      () => env.STOCK_COUNTS.sendBatch(parts.map((p) => ({ body: { envelope, importId, rows: p } satisfies ImportMessage }))),
      { batches: parts.length },
    );
  } catch (err) {
    // sendBatch is all or nothing, so no message is on the queue. Without this,
    // the import would show "running" forever with nothing left to finish it.
    await forTenant(env, tenant, (db) =>
      db.query(
        `update stock_imports set status = 'refused', refused_reason = $3, finished_at = now()
          where org_id = $1 and import_id = $2::uuid and status = 'running'`,
        [tenant.orgId, importId, QUEUE_FAILED],
      ),
    );
    throw new ImportQueueError(importId, err);
  }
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

/** Recomputes the import's counts from stock_import_rows, and finishes it when every row is handled. Safe to repeat. */
async function refreshCounts(db: Client, orgId: string, importId: string): Promise<void> {
  await db.query(
    `update stock_imports i
        set rows_done   = c.done,
            rows_failed = c.failed,
            status      = case when i.status = 'running' and c.done + c.failed >= i.total_rows then 'finished' else i.status end,
            finished_at = case when i.status = 'running' and c.done + c.failed >= i.total_rows then now() else i.finished_at end
       from (select count(*) filter (where outcome = 'done')::int as done,
                    count(*) filter (where outcome = 'failed')::int as failed
               from stock_import_rows where org_id = $1 and import_id = $2) c
      where i.org_id = $1 and i.import_id = $2`,
    [orgId, importId],
  );
}

async function refuse(env: Env, tenant: TenantContext, importId: string, reason: string): Promise<void> {
  await forTenant(env, tenant, async (db) => {
    await db.query(
      `update stock_imports set status = 'refused', refused_reason = $3, finished_at = now()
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
  const tenant = backgroundTenant(envelope, role ?? "member");

  return withSpan("queue.import_consume", tenant, async () => {

  // The import must exist IN THE ENVELOPE'S COMPANY, have been started by this
  // user, and still be running. Row-level security plus org_id = $1 means a
  // message naming another company's import finds nothing.
  const found = await forTenant(env, tenant, async (db) => {
    const { rows: r } = await db.query<{ status: string; started_by: string }>(
      `select status, started_by from stock_imports where org_id = $1 and import_id = $2`,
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
    await refuse(env, tenant, importId, "The user who started this import is no longer a company manager, so the remaining rows were not imported.");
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
          `insert into stock_import_rows (org_id, import_id, row_number, outcome) values ($1, $2, $3, 'done')
           on conflict do nothing returning row_number`,
          [tenant.orgId, importId, row.n],
        );
        if (claimed.rowCount === 0) {
          await db.query("release savepoint import_row");
          continue;
        }
        const problem = rowProblem(row);
        if (problem) throw new ToolInputError(problem);
        await applyCount(db, tenant.orgId, envelope.userId, row.sku, row.counted_qty, `IMP-${importId.slice(0, 8)}-${row.n}`);
        await db.query("release savepoint import_row");
      } catch (err) {
        await db.query("rollback to savepoint import_row");
        // A data problem (unknown SKU, bad count) fails THIS row and
        // is recorded; retrying would give the same answer. Anything else is
        // thrown, so the whole message is retried later.
        if (!(err instanceof ToolInputError)) throw err;
        await db.query(
          `insert into stock_import_rows (org_id, import_id, row_number, outcome, reason) values ($1, $2, $3, 'failed', $4)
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
 * the import's own bookkeeping, never stock, in the envelope's company.
 */
export async function processDeadLetter(env: Env, body: unknown): Promise<void> {
  if (!isImportMessage(body)) return;
  const { envelope, importId, rows } = body;
  const tenant = backgroundTenant(envelope, "member");
  await forTenant(env, tenant, async (db) => {
    for (const row of rows) {
      await db.query(
        `insert into stock_import_rows (org_id, import_id, row_number, outcome, reason)
         select $1, $2, $3, 'failed', $4
          where exists (select 1 from stock_imports where org_id = $1 and import_id = $2)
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
       from stock_imports
      where org_id = $1 and started_by = $2 and ($3::uuid is null or import_id = $3::uuid)
      order by created_at desc limit 5`,
    [orgId, userId, importId ?? null],
  );
  const out: ImportStatus[] = [];
  for (const r of rows) {
    const failures = await db.query<{ row: number; reason: string }>(
      `select row_number as row, reason from stock_import_rows
        where org_id = $1 and import_id = $2 and outcome = 'failed' order by row_number limit 20`,
      [orgId, r.import_id],
    );
    out.push({ ...r, finished: r.status !== "running", failures: failures.rows, failures_not_shown: Math.max(0, r.rows_failed - failures.rows.length) });
  }
  return out;
}
