import type { Client } from "pg";
import { backgroundTenant, isEnvelope, UUID } from "./background";
import { overPlanReason } from "./billing";
import { forTenant } from "./db";
import { currentRole } from "./identity";
import { withSpan } from "./observability";
import { tenantEnvelope, type TenantContext, type TenantEnvelope } from "./tenant";

/**
 * Step 13: year-end sales reports as a Cloudflare Workflow.
 *
 *   start_sales_report     saves a `sales_reports` row, starts ONE Workflow
 *                          instance (its id is the run id) and answers at once.
 *   SalesReportWorkflow    (src/report-workflow.ts) runs these durable steps:
 *     1. check the run      the row exists in the envelope's company, was
 *                           started by the envelope's user, who is still a member
 *     2. read orders page N one page of the year's orders, summed per page
 *     3. save report        the finished summary, status awaiting_approval
 *     4. wait for approval  step.waitForEvent, up to 7 days, using no CPU
 *     5. publish            re-checks BOTH people's rights, then publishes
 *   get_report_status      reads the row (and the engine's status if it failed)
 *   approve_report         admin only: sends the approval event to the run
 *
 * Every step is safe to run twice: reads change nothing, and each write is
 * an UPDATE guarded by the status it expects, so a retried step that already
 * wrote finds nothing left to do.
 */

export const APPROVAL_EVENT = "report-approval";
// Step 14: a report longer than this many months first asks the user to confirm.
export const CONFIRM_ABOVE_MONTHS = 12;
export const MAX_MONTHS = 36;
export const CONFIRM_EVENT = "report-confirmation";
export const CONFIRM_TIMEOUT = "1 day";
export const APPROVAL_TIMEOUT = "7 days";
export const PAGE_SIZE = 500; // orders per "read orders page" step
export const MAX_PAGES = 200; // 100,000 orders a year; more is marked as cut short
export const STEP_RETRIES = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "2 minutes" } as const;
/** Who may approve: publishing a company-wide report is an admin decision. */
export const APPROVER_ROLE = "admin";

export interface ReportParams {
  envelope: TenantEnvelope;
  runId: string;
  year: number; // the year the period starts in
  // Step 14: any run of 1 to 36 months. Step 13's start_sales_report sends
  // the calendar year: from "<year>-01", 12 months.
  from: string; // "YYYY-MM"
  months: number;
  // True when no confirmation is needed (12 months or less, or a client
  // without Tasks that confirmed with confirm_large).
  confirmed: boolean;
}

/** A report period: the first month and how many months. */
export interface Period {
  from: string; // "YYYY-MM"
  months: number;
}

/** Sent by tasks/update when the user answers the confirmation form. */
export interface ConfirmationPayload {
  userId: string;
  accept: boolean;
  requestId: string;
}

export interface ApprovalPayload {
  approverUserId: string;
  requestId: string;
}

/** What one "read orders page" step returns: small sums, not rows. */
export interface PageTotals {
  orders: number;
  cents: number;
  months: Record<string, number>; // "2026-03" -> cents
  products: Record<string, { units: number; cents: number }>;
  customers: Record<string, number>; // name -> cents
}

export interface Page {
  totals: PageTotals;
  next: string | null; // the last order_id read, or null when this was the last page
}

export interface SalesReport {
  year: number;
  from: string;
  months_covered: number;
  orders: number;
  revenue: number;
  months: { month: string; revenue: number }[];
  top_products: { name: string; units: number; revenue: number }[];
  top_customers: { name: string; revenue: number }[];
  pages: number;
  cut_short: boolean;
}

export type RunOutcome = "published" | "refused" | "expired" | "invalid" | "failed" | "cancelled";

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** The months of a period, oldest first, as "YYYY-MM". */
export function periodMonths(p: Period): string[] {
  const [y, m] = p.from.split("-").map(Number);
  return Array.from({ length: p.months }, (_, i) => {
    const d = new Date(Date.UTC(y, m - 1 + i, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  });
}

export function isPeriod(p: Period): boolean {
  return MONTH.test(p.from) && Number.isInteger(p.months) && p.months >= 1 && p.months <= MAX_MONTHS;
}

export function needsConfirmation(p: Period): boolean {
  return p.months > CONFIRM_ABOVE_MONTHS;
}

export function isConfirmation(p: unknown): p is ConfirmationPayload {
  const v = p as ConfirmationPayload;
  return Boolean(v && typeof v.userId === "string" && v.userId.length <= 64 && typeof v.accept === "boolean" && typeof v.requestId === "string");
}

export function isReportParams(p: unknown): p is ReportParams {
  const v = p as ReportParams;
  return Boolean(
    v &&
      isEnvelope(v.envelope) &&
      UUID.test(v.runId) &&
      Number.isInteger(v.year) &&
      v.year >= 2000 &&
      v.year <= 2100 &&
      typeof v.from === "string" &&
      isPeriod({ from: v.from, months: v.months }) &&
      Number(v.from.slice(0, 4)) === v.year &&
      typeof v.confirmed === "boolean",
  );
}

export function isApproval(p: unknown): p is ApprovalPayload {
  const v = p as ApprovalPayload;
  return Boolean(v && typeof v.approverUserId === "string" && v.approverUserId.length <= 64 && typeof v.requestId === "string");
}

// ---------- the tool side (inside a request, with a verified tenant) ----------

/** Saves the run row, then starts the Workflow. The run id is the instance id. */
export async function startReport(
  env: Env,
  tenant: TenantContext,
  period: Period,
  confirmed = !needsConfirmation(period),
): Promise<{ run_id: string; year: number }> {
  const runId = crypto.randomUUID();
  const year = Number(period.from.slice(0, 4));
  await forTenant(env, tenant, async (db) => {
    await db.query(
      `insert into sales_reports (org_id, run_id, started_by, report_year, period_start, period_months)
       values ($1, $2, $3, $4, ($5::text || '-01')::date, $6)`,
      [tenant.orgId, runId, tenant.userId, year, period.from, period.months],
    );
  });
  const params: ReportParams = { envelope: tenantEnvelope(tenant), runId, year, from: period.from, months: period.months, confirmed };
  try {
    await withSpan("workflow.start", tenant, () => env.SALES_REPORT.create({ id: runId, params }), { months: period.months });
  } catch (err) {
    await setStatus(env, tenant, runId, ["running"], "failed", "start", "The report could not be started. Try again in a minute.");
    throw err;
  }
  return { run_id: runId, year };
}

export interface ReportRow {
  run_id: string;
  report_year: number;
  period_from: string; // "YYYY-MM"
  period_months: number;
  period_orders: number | null;
  updated_at: string;
  status: string;
  current_step: string;
  started_by: string;
  approved_by: string | null;
  refused_reason: string | null;
  report: SalesReport | null;
  created_at: string;
  published_at: string | null;
}

/** A timestamp as an ISO 8601 string in UTC, as the Tasks extension expects. */
const iso = (col: string) => `to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/** The caller's company's runs (at most 5), or one run. Never another company's. */
export async function listReports(env: Env, tenant: TenantContext, runId?: string): Promise<ReportRow[]> {
  return forTenant(env, tenant, async (db) => {
    const { rows } = await db.query<ReportRow>(
      `select run_id::text, report_year, to_char(period_start, 'YYYY-MM') as period_from, period_months, period_orders,
              status, current_step, started_by, approved_by, refused_reason, report,
              ${iso("created_at")} as created_at, ${iso("updated_at")} as updated_at, ${iso("published_at")} as published_at
         from sales_reports
        where org_id = $1 and ($2::uuid is null or run_id = $2::uuid)
        order by created_at desc
        limit 5`,
      [tenant.orgId, runId ?? null],
    );
    return rows;
  });
}

/** The engine's own view, used only to explain a run that failed or was stopped. */
export async function engineStatus(env: Env, runId: string): Promise<{ status: string; error?: string }> {
  try {
    const s = await (await env.SALES_REPORT.get(runId)).status();
    return { status: s.status, error: s.error?.message };
  } catch {
    return { status: "unknown" };
  }
}

// ---------- the Workflow side (no token: only the envelope) ----------

/** Step 1. Is this a real run of this company and user, and may they still run it? */
export async function checkRun(env: Env, p: ReportParams): Promise<"ok" | "invalid" | "refused"> {
  const role = await currentRole(env, p.envelope.orgId, p.envelope.userId);
  const tenant = backgroundTenant(env, p.envelope, role ?? "member");
  const row = await forTenant(env, tenant, async (db) => {
    const { rows } = await db.query<{ started_by: string; report_year: number; period_from: string; period_months: number }>(
      `select started_by, report_year, to_char(period_start, 'YYYY-MM') as period_from, period_months
         from sales_reports where org_id = $1 and run_id = $2`,
      [tenant.orgId, p.runId],
    );
    return rows[0];
  });
  // Forged params (another company, user, year or period) find no matching row.
  if (!row || row.started_by !== p.envelope.userId || row.report_year !== p.year || row.period_from !== p.from || row.period_months !== p.months) {
    console.error(`org:${p.envelope.orgId} request:${p.envelope.requestId} report:${p.runId} not found for this company and user; run stopped`);
    return "invalid";
  }
  if (role === null) {
    await setStatus(env, tenant, p.runId, ["running"], "refused", "check the run", "The person who started this report is no longer a member of the company, so it was not built.");
    return "refused";
  }
  // Step 20: a cancelled plan stops queued work (check only; nothing is counted).
  const overPlan = await overPlanReason(env, tenant);
  if (overPlan) {
    await setStatus(env, tenant, p.runId, ["running"], "refused", "check the run", `${overPlan} The report was not built.`);
    return "refused";
  }
  await setStatus(env, tenant, p.runId, ["running"], "running", "reading orders");
  return "ok";
}

/**
 * Step 14 (only for a period over 12 months). Counts the period's orders and
 * moves the run to awaiting_confirmation; the task then shows input_required
 * with a form that states the size and asks the user to confirm.
 */
export async function askToConfirm(env: Env, p: ReportParams): Promise<number> {
  const tenant = backgroundTenant(env, p.envelope, "member");
  return forTenant(env, tenant, async (db) => {
    const { rows } = await db.query<{ n: number }>(
      `select count(*)::int as n from orders
        where org_id = $1 and order_date >= ($2::text || '-01')::date and order_date < ($2::text || '-01')::date + make_interval(months => $3::int)`,
      [tenant.orgId, p.from, p.months],
    );
    const n = rows[0].n;
    await db.query(
      `update sales_reports set status = 'awaiting_confirmation', period_orders = $3, current_step = $4, updated_at = now()
        where org_id = $1 and run_id = $2 and status = 'running'`,
      [tenant.orgId, p.runId, n, `waiting for you to confirm a ${p.months}-month report`],
    );
    return n;
  });
}

/**
 * Step 14. The user's answer arrived, maybe hours later. It must come from
 * the user who started the run (the same company is given: the event only
 * reaches this company's run), and that user must STILL be a member right
 * now. Otherwise, or if they said no, the run is cancelled with a reason.
 */
export async function applyConfirmation(env: Env, p: ReportParams, answer: ConfirmationPayload | null): Promise<"go" | "cancelled"> {
  const role = await currentRole(env, p.envelope.orgId, p.envelope.userId);
  const tenant = backgroundTenant(env, p.envelope, role ?? "member");
  let reason: string | null = null;
  if (role === null) reason = "The person who started this report is no longer a member of the company, so it was cancelled.";
  else if (answer === null) reason = `Nobody confirmed the ${p.months}-month report within ${CONFIRM_TIMEOUT}, so it was cancelled.`;
  else if (answer.userId !== p.envelope.userId) reason = "The answer did not come from the person who started this report, so it was cancelled.";
  else if (!answer.accept) reason = `You chose not to build the ${p.months}-month report, so it was cancelled.`;
  if (reason) {
    await setStatus(env, tenant, p.runId, ["awaiting_confirmation"], "cancelled", "cancelled", reason);
    return "cancelled";
  }
  await setStatus(env, tenant, p.runId, ["awaiting_confirmation"], "running", "reading orders");
  return "go";
}

/** Step 2 (one per page). Reads one page of the year's orders and returns only sums. */
export async function readPage(env: Env, p: ReportParams, after: string, n: number): Promise<Page> {
  const tenant = backgroundTenant(env, p.envelope, "member");
  return forTenant(env, tenant, async (db) => {
    const { rows } = await db.query<{ order_id: string; month: string; customer: string; product: string; quantity: number; unit_price: string }>(
      `with page as (
         select order_id, order_date, customer_id
           from orders
          where org_id = $1 and order_date >= ($2::text || '-01')::date and order_date < ($2::text || '-01')::date + make_interval(months => $5::int)
            and order_id > $3::bigint
          order by order_id
          limit $4
       )
       select pg.order_id::text, to_char(pg.order_date, 'YYYY-MM') as month, c.name as customer,
              pr.name as product, i.quantity, i.unit_price::text
         from page pg
         join customers c on c.org_id = $1 and c.customer_id = pg.customer_id
         join order_items i on i.org_id = $1 and i.order_id = pg.order_id
         join products pr on pr.org_id = $1 and pr.product_id = i.product_id
        order by pg.order_id`,
      [tenant.orgId, p.from, after, PAGE_SIZE, p.months],
    );
    await progress(db, tenant.orgId, p.runId, `reading orders page ${n}`);
    const totals: PageTotals = { orders: 0, cents: 0, months: {}, products: {}, customers: {} };
    const seen = new Set<string>();
    for (const r of rows) {
      if (!seen.has(r.order_id)) {
        seen.add(r.order_id);
        totals.orders++;
      }
      // Whole cents, so the sums are exact (no floating-point drift).
      const cents = Math.round(Number(r.unit_price) * 100) * r.quantity;
      totals.cents += cents;
      totals.months[r.month] = (totals.months[r.month] ?? 0) + cents;
      const prod = (totals.products[r.product] ??= { units: 0, cents: 0 });
      prod.units += r.quantity;
      prod.cents += cents;
      totals.customers[r.customer] = (totals.customers[r.customer] ?? 0) + cents;
    }
    const last = rows.at(-1)?.order_id ?? null;
    return { totals, next: seen.size === PAGE_SIZE ? last : null };
  });
}

/** Combines the page sums into the report. Pure, so replaying it gives the same report. */
export function buildReport(period: Period, pages: PageTotals[], cutShort: boolean): SalesReport {
  const months: Record<string, number> = {};
  const products: Record<string, { units: number; cents: number }> = {};
  const customers: Record<string, number> = {};
  let orders = 0;
  let cents = 0;
  for (const p of pages) {
    orders += p.orders;
    cents += p.cents;
    for (const [m, c] of Object.entries(p.months)) months[m] = (months[m] ?? 0) + c;
    for (const [name, v] of Object.entries(p.products)) {
      const t = (products[name] ??= { units: 0, cents: 0 });
      t.units += v.units;
      t.cents += v.cents;
    }
    for (const [name, c] of Object.entries(p.customers)) customers[name] = (customers[name] ?? 0) + c;
  }
  const money = (c: number) => c / 100;
  return {
    year: Number(period.from.slice(0, 4)),
    from: period.from,
    months_covered: period.months,
    orders,
    revenue: money(cents),
    months: periodMonths(period).map((m) => ({ month: m, revenue: money(months[m] ?? 0) })),
    top_products: Object.entries(products)
      .sort((a, b) => b[1].cents - a[1].cents || a[0].localeCompare(b[0]))
      .slice(0, 10)
      .map(([name, v]) => ({ name, units: v.units, revenue: money(v.cents) })),
    top_customers: Object.entries(customers)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 10)
      .map(([name, c]) => ({ name, revenue: money(c) })),
    pages: pages.length,
    cut_short: cutShort,
  };
}

/** Step 3. Saves the report once; a retry finds the status already moved on. */
export async function saveReport(env: Env, p: ReportParams, report: SalesReport): Promise<void> {
  const tenant = backgroundTenant(env, p.envelope, "member");
  await forTenant(env, tenant, async (db) => {
    await db.query(
      `update sales_reports
          set report = $3, status = 'awaiting_approval', current_step = 'waiting for an admin to approve', updated_at = now()
        where org_id = $1 and run_id = $2 and status = 'running'`,
      [tenant.orgId, p.runId, JSON.stringify(report)],
    );
  });
}

/**
 * Step 5. Runs AFTER the approval arrived, maybe days later, so it re-checks
 * in the database, right now, that the approver is still an admin of THIS
 * company and that the starter is still a member. If either lost the right,
 * the report is refused with a clear reason and nothing is published.
 */
export async function publish(env: Env, p: ReportParams, approval: ApprovalPayload): Promise<"published" | "refused" | "skipped"> {
  const [approverRole, starterRole] = await Promise.all([
    currentRole(env, p.envelope.orgId, approval.approverUserId),
    currentRole(env, p.envelope.orgId, p.envelope.userId),
  ]);
  const tenant = backgroundTenant(env, p.envelope, starterRole ?? "member");
  let reason: string | null = null;
  if (approverRole === null) reason = "The admin who approved this report is no longer a member of the company, so it was not published.";
  else if (approverRole !== APPROVER_ROLE) reason = "The person who approved this report is no longer a company admin, so it was not published.";
  else if (starterRole === null) reason = "The person who started this report is no longer a member of the company, so it was not published.";

  return forTenant(env, tenant, async (db) => {
    if (reason) {
      const r = await db.query(
        `update sales_reports set status = 'refused', refused_reason = $3, current_step = 'publish', updated_at = now()
          where org_id = $1 and run_id = $2 and status = 'awaiting_approval'`,
        [tenant.orgId, p.runId, reason],
      );
      console.warn(`org:${p.envelope.orgId} request:${approval.requestId} report:${p.runId} refused: ${reason}`);
      return r.rowCount ? "refused" : "skipped";
    }
    const r = await db.query(
      `update sales_reports
          set status = 'published', approved_by = $3, published_at = now(), current_step = 'published', updated_at = now()
        where org_id = $1 and run_id = $2 and status = 'awaiting_approval'`,
      [tenant.orgId, p.runId, approval.approverUserId],
    );
    return r.rowCount ? "published" : "skipped";
  });
}

/** Ends a run that will not go on (timed out, failed, refused). Only moves forward from the given statuses. */
export async function finishRun(env: Env, p: ReportParams, status: "expired" | "failed", reason: string): Promise<void> {
  const tenant = backgroundTenant(env, p.envelope, "member");
  await setStatus(env, tenant, p.runId, ["running", "awaiting_confirmation", "awaiting_approval"], status, status === "expired" ? "wait for approval" : "failed", reason);
}

async function setStatus(
  env: Env,
  tenant: Pick<TenantContext, "orgId" | "route">,
  runId: string,
  from: string[],
  to: string,
  step: string,
  reason: string | null = null,
): Promise<void> {
  await forTenant(env, tenant, async (db) => {
    await db.query(
      `update sales_reports set status = $4, current_step = $5, refused_reason = coalesce($6, refused_reason), updated_at = now()
        where org_id = $1 and run_id = $2 and status = any($3::text[])`,
      [tenant.orgId, runId, from, to, step, reason],
    );
  });
}

async function progress(db: Client, orgId: string, runId: string, step: string): Promise<void> {
  await db.query(`update sales_reports set current_step = $3, updated_at = now() where org_id = $1 and run_id = $2 and status = 'running'`, [orgId, runId, step]);
}

// ---------- approve_report (inside a request) ----------

/** Sends the approval event, after checking the run is this company's and is waiting. */
export async function approveReport(env: Env, tenant: TenantContext, runId: string): Promise<{ ok: true } | { ok: false; message: string }> {
  const [row] = await listReports(env, tenant, runId);
  if (!row) return { ok: false, message: `No report run ${runId} was found in your company. Call get_report_status to see your company's runs.` };
  if (row.status !== "awaiting_approval") {
    return { ok: false, message: `Report ${runId} is "${row.status}", not waiting for approval, so there is nothing to approve. ${row.status === "running" ? "Check again with get_report_status in a minute." : ""}`.trim() };
  }
  const payload: ApprovalPayload = { approverUserId: tenant.userId, requestId: tenant.requestId };
  await (await env.SALES_REPORT.get(runId)).sendEvent({ type: APPROVAL_EVENT, payload });
  return { ok: true };
}

// ---------- step 14: the Tasks extension (tasks/get, tasks/update, tasks/cancel) ----------

/** Statuses after which the report is built: the task is completed. */
const BUILT = new Set(["awaiting_approval", "published"]);

/**
 * tasks/cancel. Stops the Workflow run and records why. Only a run that is
 * still being built (or waiting for confirmation) can be cancelled; a built
 * report is a completed task.
 */
export async function cancelRun(env: Env, tenant: TenantContext, row: ReportRow): Promise<{ ok: true } | { ok: false; message: string }> {
  if (row.status !== "running" && row.status !== "awaiting_confirmation") {
    return { ok: false, message: `This task is already ${row.report ? "completed" : row.status}, so it can't be cancelled.` };
  }
  try {
    await (await env.SALES_REPORT.get(row.run_id)).terminate();
  } catch (err) {
    // Already finished in the engine (for example it failed a moment ago):
    // still record the cancel, so the task shows a clear final state.
    console.warn(`org:${tenant.orgId} request:${tenant.requestId} report:${row.run_id} terminate: ${err instanceof Error ? err.message : String(err)}`);
  }
  await setStatus(env, tenant, row.run_id, ["running", "awaiting_confirmation"], "cancelled", "cancelled", "Cancelled at the user's request.");
  return { ok: true };
}

/** tasks/update: sends the user's answer to the run that is waiting for it. */
export async function answerConfirmation(env: Env, tenant: TenantContext, row: ReportRow, accept: boolean): Promise<void> {
  const payload: ConfirmationPayload = { userId: tenant.userId, accept, requestId: tenant.requestId };
  await (await env.SALES_REPORT.get(row.run_id)).sendEvent({ type: CONFIRM_EVENT, payload });
}

/** The confirmation form shown while a task is input_required. */
export function confirmationRequest(row: ReportRow) {
  const orders = row.period_orders ?? 0;
  return {
    method: "elicitation/create" as const,
    params: {
      mode: "form" as const,
      message: `This sales report covers ${row.period_months} months from ${row.period_from} (${orders} orders), more than the usual ${CONFIRM_ABOVE_MONTHS}. It takes longer to build. Build it?`,
      requestedSchema: {
        type: "object",
        properties: {
          confirm: { type: "boolean", title: `Build the ${row.period_months}-month report`, default: false },
        },
        required: ["confirm"],
      },
    },
  };
}

/** The key of our one input request; tasks/update answers it under the same key. */
export const CONFIRM_KEY = "confirm_large_report";

/** The finished report as an ordinary tool result: what tasks/get returns when completed. */
export function reportToolResult(row: ReportRow) {
  const r = row.report!;
  const top = r.top_products.slice(0, 5);
  const text =
    `Sales report ${row.run_id}: ${r.months_covered} months from ${r.from}, ${r.orders} orders, revenue ${r.revenue.toFixed(2)}. ` +
    `Top products: ${top.map((p) => `${p.name} (${p.revenue.toFixed(2)})`).join(", ") || "none"}. ` +
    (row.status === "published" ? "It is published." : "It is waiting for an admin to approve it with approve_report.");
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: {
      run_id: row.run_id,
      status: row.status,
      report: { ...r, top_products: top, top_customers: r.top_customers.slice(0, 5) },
    },
  };
}

/**
 * Maps a run to the Tasks extension's task object. The run row is the one
 * source of truth; the Workflow engine is asked only when the row still
 * says running, to notice a run that crashed.
 */
export async function taskView(env: Env, row: ReportRow) {
  const base = {
    taskId: row.run_id,
    createdAt: row.created_at,
    lastUpdatedAt: row.updated_at,
    ttlMs: null,
    pollIntervalMs: 3000,
    statusMessage: row.current_step,
  };
  if (row.report && BUILT.has(row.status)) return { ...base, status: "completed" as const, result: reportToolResult(row) };
  if (row.report) return { ...base, status: "completed" as const, statusMessage: `${row.status}: ${row.refused_reason ?? ""}`.trim(), result: reportToolResult(row) };
  switch (row.status) {
    case "awaiting_confirmation":
      return { ...base, status: "input_required" as const, inputRequests: { [CONFIRM_KEY]: confirmationRequest(row) } };
    case "cancelled":
      return { ...base, status: "cancelled" as const, statusMessage: row.refused_reason ?? "Cancelled." };
    case "running": {
      const e = await engineStatus(env, row.run_id);
      if (e.status === "errored" || e.status === "terminated") {
        return { ...base, status: "failed" as const, error: { code: -32603, message: e.error ?? "The report job stopped unexpectedly." } };
      }
      return { ...base, status: "working" as const };
    }
    default:
      // failed, refused or expired before the report was built
      return { ...base, status: "failed" as const, error: { code: -32603, message: row.refused_reason ?? `The report ${row.status}.` } };
  }
}

/** What generate_sales_report returns to a client that supports Tasks. */
export function createTaskResult(runId: string, statusMessage: string) {
  const now = new Date().toISOString();
  return { resultType: "task" as const, taskId: runId, status: "working" as const, statusMessage, createdAt: now, lastUpdatedAt: now, ttlMs: null, pollIntervalMs: 3000 };
}

/** Counts a period's orders (for the plain two-call confirmation fallback). */
export async function countOrders(env: Env, tenant: TenantContext, period: Period): Promise<number> {
  return forTenant(env, tenant, async (db) => {
    const { rows } = await db.query<{ n: number }>(
      `select count(*)::int as n from orders
        where org_id = $1 and order_date >= ($2::text || '-01')::date and order_date < ($2::text || '-01')::date + make_interval(months => $3::int)`,
      [tenant.orgId, period.from, period.months],
    );
    return rows[0].n;
  });
}
