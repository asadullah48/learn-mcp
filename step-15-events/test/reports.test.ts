import { env, introspectWorkflow, introspectWorkflowInstance } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { callTool, mcp } from "./mcp-client";
import { addMember, companyOf, connectAs, hasTestDb, insertFixture } from "./helpers";
import { bearer, connect, registerClient, setActiveCompany, signUp, type TestUser } from "./oauth-helper";
import { APPROVAL_EVENT, buildReport, isApproval, isReportParams, type PageTotals, type ReportParams } from "../src/reports";

// Step 13: year-end sales reports as a Cloudflare Workflow. The Workflows
// test helpers let a test watch a real run step by step, make a step fail,
// send the approval event, or make the wait time out, all without waiting
// real minutes or days.
const text = (body: any) => body.result?.content?.[0]?.text ?? JSON.stringify(body);

/** Reads a run's row straight from the database as the owner (for checks only). */
async function runRow(orgId: string, runId: string) {
  const db = await connectAs("owner");
  try {
    await db.query("begin");
    await db.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    const { rows } = await db.query("select * from sales_reports where org_id = $1 and run_id = $2", [orgId, runId]);
    await db.query("rollback");
    return rows[0];
  } finally {
    await db.end();
  }
}

/** Starts a report through the tool and returns the run id and the introspected instance. */
async function startWatched(token: string, year = 2026, configure?: Parameters<Awaited<ReturnType<typeof introspectWorkflow>>["modifyAll"]>[0]) {
  const wf = await introspectWorkflow(env.SALES_REPORT);
  if (configure) await wf.modifyAll(configure);
  const res = await callTool("start_sales_report", { year }, bearer(token));
  expect(res.body.result.isError).toBeFalsy();
  const runId = res.body.result.structuredContent.run_id as string;
  const [instance] = await wf.get();
  return { runId, instance, wf };
}

describe("step 13 report helpers (unit)", () => {
  it("adds up pages into one report with exact cents, 12 months and top lists", () => {
    const pages: PageTotals[] = [
      { orders: 2, cents: 1_880_000 + 900_000, months: { "2026-01": 1_880_000, "2026-02": 900_000 }, products: { "Cold Box": { units: 3, cents: 2_600_000 }, Tape: { units: 10, cents: 180_000 } }, customers: { "Ali Store": 1_880_000, "Bilal Mart": 900_000 } },
      { orders: 1, cents: 100_000, months: { "2026-02": 100_000 }, products: { Tape: { units: 5, cents: 100_000 } }, customers: { "Ali Store": 100_000 } },
    ];
    const r = buildReport({ from: "2026-01", months: 12 }, pages, false);
    expect(r).toMatchObject({ year: 2026, orders: 3, revenue: 28_800, pages: 2, cut_short: false });
    expect(r.months).toHaveLength(12);
    expect(r.months[1]).toEqual({ month: "2026-02", revenue: 10_000 });
    expect(r.top_products[0]).toEqual({ name: "Cold Box", units: 3, revenue: 26_000 });
    expect(r.top_products[1]).toEqual({ name: "Tape", units: 15, revenue: 2_800 });
    expect(r.top_customers[0]).toEqual({ name: "Ali Store", revenue: 19_800 });
  });

  it("refuses Workflow params and approval payloads with a bad shape", () => {
    const ok: ReportParams = { envelope: { orgId: "org1", userId: "u1", requestId: "r" }, runId: crypto.randomUUID(), year: 2026, from: "2026-01", months: 12, confirmed: true };
    expect(isReportParams(ok)).toBe(true);
    expect(isReportParams({ ...ok, runId: "x" })).toBe(false);
    expect(isReportParams({ ...ok, year: 1999 })).toBe(false);
    expect(isReportParams({ ...ok, months: 37 })).toBe(false); // step 14: at most 36 months
    expect(isReportParams({ ...ok, from: "2026-13" })).toBe(false);
    expect(isReportParams({ ...ok, year: 2025 })).toBe(false); // year must match from
    expect(isReportParams({ ...ok, envelope: { ...ok.envelope, orgId: "org:1;drop" } })).toBe(false);
    expect(isApproval({ approverUserId: "u1", requestId: "r" })).toBe(true);
    expect(isApproval({ approverUserId: 5 })).toBe(false);
  });
});

describe("step 13 report tools (no database needed)", () => {
  let clientId = "";
  let admin: TestUser;
  let adminToken = "";
  beforeAll(async () => {
    clientId = await registerClient();
    admin = await signUp("Reporter");
    adminToken = await connect(admin, clientId);
  });

  it("lists the three report tools with the right annotations and no company or user input", async () => {
    const { body } = await mcp("tools/list", {}, bearer(adminToken));
    const tool = (n: string) => body.result.tools.find((t: { name: string }) => t.name === n);
    expect(tool("start_sales_report").annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(tool("get_report_status").annotations.readOnlyHint).toBe(true);
    expect(tool("approve_report").annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    expect(Object.keys(tool("start_sales_report").inputSchema.properties)).toEqual(["year"]);
    expect(Object.keys(tool("approve_report").inputSchema.properties)).toEqual(["run_id"]);
  });

  it("a member can't approve a report (403), and a year out of range is refused", async () => {
    const member = await signUp("ReportClerk");
    await addMember(await companyOf(admin.userId), member.userId, "member");
    await setActiveCompany(member, await companyOf(admin.userId));
    const res = await callTool("approve_report", { run_id: crypto.randomUUID() }, bearer(await connect(member, clientId)));
    expect(res.body.result.isError).toBe(true);
    expect(text(res.body)).toContain("403");
    const bad = await callTool("start_sales_report", { year: 1850 }, bearer(adminToken));
    expect(bad.body.result?.isError ?? Boolean(bad.body.error)).toBe(true);
  });
});

describe.skipIf(!hasTestDb)("step 13 report Workflow (with the test database)", () => {
  let clientId = "";
  let ali: TestUser, bea: TestUser;
  let orgA = "", orgB = "";
  let tokenA = "", tokenB = "";

  beforeAll(async () => {
    clientId = await registerClient();
    ali = await signUp("RepAli");
    bea = await signUp("RepBea");
    orgA = await companyOf(ali.userId);
    orgB = await companyOf(bea.userId);
    await insertFixture(orgA);
    await insertFixture(orgB);
    tokenA = await connect(ali, clientId);
    tokenB = await connect(bea, clientId);
  });

  it("builds the report, waits for approval, and publishes after approve_report", async () => {
    const { runId, instance, wf } = await startWatched(tokenA);
    try {
      await instance.waitForStepResult({ name: "save report" });
      const waiting = (await callTool("get_report_status", { run_id: runId }, bearer(tokenA))).body.result.structuredContent.runs[0];
      expect(waiting).toMatchObject({ status: "awaiting_approval", year: 2026, started_by_you: true });
      // The fixture's exact numbers: 3 orders, 28,800 in 2026.
      expect(waiting.report).toMatchObject({ orders: 3, revenue: 28_800, cut_short: false });
      expect(waiting.report.months[0]).toEqual({ month: "2026-01", revenue: 18_800 });
      expect(waiting.report.top_customers[0]).toEqual({ name: "Ali Store", revenue: 19_800 });

      const ok = await callTool("approve_report", { run_id: runId }, bearer(tokenA));
      expect(ok.body.result.isError).toBeFalsy();
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "published" });
      const row = await runRow(orgA, runId);
      expect(row).toMatchObject({ status: "published", approved_by: ali.userId, current_step: "published" });
      expect(row.published_at).not.toBeNull();
      // Approving again changes nothing.
      const again = await callTool("approve_report", { run_id: runId }, bearer(tokenA));
      expect(text(again.body)).toContain("not waiting for approval");
    } finally {
      await wf.dispose();
    }
  });

  it("reads a big year in several saved pages (1,100 orders, 3 pages)", async () => {
    const boss = await signUp("BigYear");
    const org = await companyOf(boss.userId);
    await insertFixture(org);
    const db = await connectAs("owner");
    try {
      await db.query("begin");
      await db.query("select set_config('app.tenant_id', $1, true)", [org]);
      await db.query(
        `insert into orders (org_id, order_ref, customer_id, order_date)
         select $1, 'BULK-' || g, (select min(customer_id) from customers where org_id = $1), date '2025-01-01' + (g % 365)
           from generate_series(1, 1100) g`,
        [org],
      );
      await db.query(
        `insert into order_items (org_id, order_id, product_id, quantity, unit_price)
         select $1, o.order_id, (select min(product_id) from products where org_id = $1), 1, 10
           from orders o where o.org_id = $1 and o.order_ref like 'BULK-%'`,
        [org],
      );
      await db.query("commit");
    } finally {
      await db.end();
    }
    const { runId, instance, wf } = await startWatched(await connect(boss, clientId), 2025);
    try {
      await instance.waitForStepResult({ name: "save report" });
      const row = await runRow(org, runId);
      expect(row.report).toMatchObject({ orders: 1100, revenue: 11_000, pages: 3, cut_short: false });
      // The 2026 fixture orders are not in the 2025 report.
      expect(row.report.months.reduce((s: number, m: { revenue: number }) => s + m.revenue, 0)).toBe(11_000);
    } finally {
      await wf.dispose();
    }
  });

  it("retries a failed step: page 1 fails twice (Neon asleep), then the run still finishes", async () => {
    const { runId, instance, wf } = await startWatched(tokenA, 2026, async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read orders page 1" }, new Error("Neon is waking up"), 2);
    });
    try {
      await instance.waitForStepResult({ name: "save report" });
      expect((await runRow(orgA, runId)).report).toMatchObject({ orders: 3, revenue: 28_800 });
    } finally {
      await wf.dispose();
    }
  });

  it("a step that keeps failing ends the run as failed, and get_report_status says so", async () => {
    const { runId, instance, wf } = await startWatched(tokenA, 2026, async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read orders page 1" }, new Error("Neon is down"));
    });
    try {
      await instance.waitForStatus("errored");
      const status = (await callTool("get_report_status", { run_id: runId }, bearer(tokenA))).body.result.structuredContent.runs[0];
      expect(status.status).toBe("failed");
      expect(status.refused_reason).toContain("after several retries");
    } finally {
      await wf.dispose();
    }
  });

  it("an approval that never comes expires the run", async () => {
    const { runId, instance, wf } = await startWatched(tokenA, 2026, async (m) => {
      await m.forceEventTimeout({ name: "wait for approval" });
    });
    try {
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "expired" });
      expect((await runRow(orgA, runId)).status).toBe("expired");
    } finally {
      await wf.dispose();
    }
  });

  it("authority at run time: the approver is DEMOTED between approval and publish, so it is not published", async () => {
    const owner = await signUp("ReportOwner");
    const org = await companyOf(owner.userId);
    await insertFixture(org);
    const manager = await signUp("ReportManager");
    await addMember(org, manager.userId, "admin");
    const { runId, instance, wf } = await startWatched(await connect(owner, clientId));
    try {
      await instance.waitForStepResult({ name: "save report" });
      // The manager approved while still an admin (this is the payload
      // approve_report sends) and is demoted before the publish step runs.
      await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`).bind(manager.userId, org).run();
      await instance.modify(async (m) => {
        await m.mockEvent({ type: APPROVAL_EVENT, payload: { approverUserId: manager.userId, requestId: "approved-while-admin" } });
      });
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "refused" });
      const row = await runRow(org, runId);
      expect(row.status).toBe("refused");
      expect(row.published_at).toBeNull();
      expect(row.refused_reason).toContain("no longer a company admin");
    } finally {
      await wf.dispose();
    }
  });

  it("authority at run time: the STARTER is removed before publish, so it is not published", async () => {
    const owner = await signUp("ReportOwner2");
    const org = await companyOf(owner.userId);
    await insertFixture(org);
    const clerk = await signUp("ReportStarter");
    await addMember(org, clerk.userId, "member");
    await setActiveCompany(clerk, org);
    const { runId, instance, wf } = await startWatched(await connect(clerk, clientId));
    try {
      await instance.waitForStepResult({ name: "save report" });
      await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?`).bind(clerk.userId, org).run();
      await instance.modify(async (m) => {
        await m.mockEvent({ type: APPROVAL_EVENT, payload: { approverUserId: owner.userId, requestId: "owner-approval" } });
      });
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "refused" });
      expect((await runRow(org, runId)).refused_reason).toContain("person who started this report is no longer a member");
    } finally {
      await wf.dispose();
    }
  });

  it("tenant isolation: B can't see or approve A's run, and forged params can't touch it", async () => {
    const { runId, instance, wf } = await startWatched(tokenA);
    try {
      await instance.waitForStepResult({ name: "save report" });
      const peek = await callTool("get_report_status", { run_id: runId }, bearer(tokenB));
      expect(peek.body.result.isError).toBe(true);
      expect(text(peek.body)).not.toContain(orgA);
      const list = await callTool("get_report_status", {}, bearer(tokenB));
      expect(JSON.stringify(list.body)).not.toContain(runId);
      const steal = await callTool("approve_report", { run_id: runId }, bearer(tokenB));
      expect(steal.body.result.isError).toBe(true);
      expect(text(steal.body)).toContain("No report run");
      expect((await runRow(orgA, runId)).status).toBe("awaiting_approval");
    } finally {
      await wf.dispose();
    }

    // A forged run: A's run id inside B's envelope. It finds no row in B, stops,
    // and leaves A's run untouched.
    const forgedId = crypto.randomUUID();
    const forged = await introspectWorkflowInstance(env.SALES_REPORT, forgedId);
    try {
      await env.SALES_REPORT.create({ id: forgedId, params: { envelope: { orgId: orgB, userId: bea.userId, requestId: "forged" }, runId, year: 2026, from: "2026-01", months: 12, confirmed: true } });
      await forged.waitForStatus("complete");
      expect(await forged.getOutput()).toEqual({ status: "invalid" });
      expect((await runRow(orgA, runId)).status).toBe("awaiting_approval");
      expect(await runRow(orgB, runId)).toBeUndefined();
    } finally {
      await forged.dispose();
    }
  });
});
