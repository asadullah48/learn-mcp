import type { Client } from "pg";
import { backgroundTenant, isEnvelope, UUID } from "./background";
import { forTenant } from "./db";
import { currentRole } from "./identity";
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
export const APPROVAL_TIMEOUT = "7 days";
export const PAGE_SIZE = 500; // orders per "read orders page" step
export const MAX_PAGES = 200; // 100,000 orders a year; more is marked as cut short
export const STEP_RETRIES = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "2 minutes" } as const;
/** Who may approve: publishing a company-wide report is an admin decision. */
export const APPROVER_ROLE = "admin";

export interface ReportParams {
  envelope: TenantEnvelope;
  runId: string;
  year: number;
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
  orders: number;
  revenue: number;
  months: { month: string; revenue: number }[];
  top_products: { name: string; units: number; revenue: number }[];
  top_customers: { name: string; revenue: number }[];
  pages: number;
  cut_short: boolean;
}

export type RunOutcome = "published" | "refused" | "expired" | "invalid" | "failed";

export function isReportParams(p: unknown): p is ReportParams {
  const v = p as ReportParams;
  return Boolean(v && isEnvelope(v.envelope) && UUID.test(v.runId) && Number.isInteger(v.year) && v.year >= 2000 && v.year <= 2100);
}

export function isApproval(p: unknown): p is ApprovalPayload {
  const v = p as ApprovalPayload;
  return Boolean(v && typeof v.approverUserId === "string" && v.approverUserId.length <= 64 && typeof v.requestId === "string");
}

// ---------- the tool side (inside a request, with a verified tenant) ----------

/** Saves the run row, then starts the Workflow. The run id is the instance id. */
export async function startReport(env: Env, tenant: TenantContext, year: number): Promise<{ run_id: string; year: number }> {
  const runId = crypto.randomUUID();
  await forTenant(env, tenant, async (db) => {
    await db.query(`insert into sales_reports (org_id, run_id, started_by, report_year) values ($1, $2, $3, $4)`, [
      tenant.orgId,
      runId,
      tenant.userId,
      year,
    ]);
  });
  const params: ReportParams = { envelope: tenantEnvelope(tenant), runId, year };
  try {
    await env.SALES_REPORT.create({ id: runId, params });
  } catch (err) {
    await setStatus(env, tenant, runId, ["running"], "failed", "start", "The report could not be started. Try again in a minute.");
    throw err;
  }
  return { run_id: runId, year };
}

export interface ReportRow {
  run_id: string;
  report_year: number;
  status: string;
  current_step: string;
  started_by: string;
  approved_by: string | null;
  refused_reason: string | null;
  report: SalesReport | null;
  created_at: string;
  published_at: string | null;
}

/** The caller's company's runs (at most 5), or one run. Never another company's. */
export async function listReports(env: Env, tenant: TenantContext, runId?: string): Promise<ReportRow[]> {
  return forTenant(env, tenant, async (db) => {
    const { rows } = await db.query<ReportRow>(
      `select run_id::text, report_year, status, current_step, started_by, approved_by, refused_reason, report,
              created_at::text, published_at::text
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
    const { rows } = await db.query<{ started_by: string; report_year: number; status: string }>(
      `select started_by, report_year, status from sales_reports where org_id = $1 and run_id = $2`,
      [tenant.orgId, p.runId],
    );
    return rows[0];
  });
  // Forged params (another company, another user, another year) find no matching row.
  if (!row || row.started_by !== p.envelope.userId || row.report_year !== p.year) {
    console.error(`org:${p.envelope.orgId} request:${p.envelope.requestId} report:${p.runId} not found for this company and user; run stopped`);
    return "invalid";
  }
  if (role === null) {
    await setStatus(env, tenant, p.runId, ["running"], "refused", "check the run", "The person who started this report is no longer a member of the company, so it was not built.");
    return "refused";
  }
  await setStatus(env, tenant, p.runId, ["running"], "running", "reading orders");
  return "ok";
}

/** Step 2 (one per page). Reads one page of the year's orders and returns only sums. */
export async function readPage(env: Env, p: ReportParams, after: string, n: number): Promise<Page> {
  const tenant = backgroundTenant(env, p.envelope, "member");
  return forTenant(env, tenant, async (db) => {
    const { rows } = await db.query<{ order_id: string; month: string; customer: string; product: string; quantity: number; unit_price: string }>(
      `with page as (
         select order_id, order_date, customer_id
           from orders
          where org_id = $1 and order_date >= make_date($2, 1, 1) and order_date < make_date($2 + 1, 1, 1)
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
      [tenant.orgId, p.year, after, PAGE_SIZE],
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
export function buildReport(year: number, pages: PageTotals[], cutShort: boolean): SalesReport {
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
    year,
    orders,
    revenue: money(cents),
    months: Array.from({ length: 12 }, (_, i) => {
      const m = `${year}-${String(i + 1).padStart(2, "0")}`;
      return { month: m, revenue: money(months[m] ?? 0) };
    }),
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
  await setStatus(env, tenant, p.runId, ["running", "awaiting_approval"], status, status === "expired" ? "wait for approval" : "failed", reason);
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
