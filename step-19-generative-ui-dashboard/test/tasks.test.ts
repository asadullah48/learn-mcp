import { env, introspectWorkflow } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { callTool, mcp } from "./mcp-client";
import { addMember, companyOf, connectAs, hasTestDb, insertFixture } from "./helpers";
import { bearer, connect, registerClient, setActiveCompany, signUp, type TestUser } from "./oauth-helper";
import { CONFIRM_EVENT, CONFIRM_KEY } from "../src/reports";
import { WIDGETS } from "../src/widgets";

// Step 14: generate_sales_report as an MCP task (Tasks extension, 2026-07-28
// wire format), backed by the step 13 Workflow. A client says it supports
// Tasks in the request's _meta; the server then answers tools/call with a
// task handle, and the client uses tasks/get, tasks/update and tasks/cancel.
const TASKS_META = { "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } } };
const text = (body: any) => body.result?.content?.[0]?.text ?? JSON.stringify(body);

/** tools/call from a client that supports Tasks. */
function callAsTask(name: string, args: Record<string, unknown>, token: string) {
  return mcp("tools/call", { name, arguments: args, _meta: TASKS_META }, bearer(token));
}
const tasksGet = (taskId: string, token: string) => mcp("tasks/get", { taskId }, bearer(token));
const tasksCancel = (taskId: string, token: string) => mcp("tasks/cancel", { taskId }, bearer(token));
const tasksUpdate = (taskId: string, answer: unknown, token: string) =>
  mcp("tasks/update", { taskId, inputResponses: { [CONFIRM_KEY]: answer } }, bearer(token));
const YES = { action: "accept", content: { confirm: true } };

async function runCount(orgId: string): Promise<number> {
  const db = await connectAs("owner");
  try {
    await db.query("begin");
    await db.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    const { rows } = await db.query("select count(*)::int as n from sales_reports where org_id = $1", [orgId]);
    await db.query("rollback");
    return rows[0].n;
  } finally {
    await db.end();
  }
}

/** Starts a report task and returns its id with the introspected Workflow instance. */
async function startTask(token: string, args: Record<string, unknown>, configure?: Parameters<Awaited<ReturnType<typeof introspectWorkflow>>["modifyAll"]>[0]) {
  const wf = await introspectWorkflow(env.SALES_REPORT);
  if (configure) await wf.modifyAll(configure);
  const res = await callAsTask("generate_sales_report", args, token);
  expect(res.body.result.resultType).toBe("task");
  const taskId = res.body.result.taskId as string;
  const [instance] = await wf.get();
  return { taskId, instance, wf, created: res.body.result };
}

describe("step 14 Tasks (no database needed)", () => {
  let token = "";
  beforeAll(async () => {
    const clientId = await registerClient();
    token = await connect(await signUp("TaskProbe"), clientId);
  });

  it("advertises the Tasks extension in server/discover", async () => {
    const { body } = await mcp("server/discover", {}, bearer(token));
    expect(body.result.capabilities.extensions).toHaveProperty("io.modelcontextprotocol/tasks");
  });

  it("lists generate_sales_report (period input, no company or user field) and points get_report_status at the TaskStatus widget", async () => {
    const { body } = await mcp("tools/list", {}, bearer(token));
    const tool = (n: string) => body.result.tools.find((t: { name: string }) => t.name === n);
    const gen = tool("generate_sales_report");
    expect(Object.keys(gen.inputSchema.properties).sort()).toEqual(["confirm_large", "from", "months"]);
    expect(gen.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(tool("get_report_status")._meta.ui.resourceUri).toBe(WIDGETS.taskStatus.uri);
  });

  it("refuses a malformed period before touching anything", async () => {
    const bad = await callAsTask("generate_sales_report", { from: "2026-13", months: 12 }, token);
    expect(bad.body.result?.isError ?? Boolean(bad.body.error)).toBe(true);
    const tooLong = await callAsTask("generate_sales_report", { from: "2024-01", months: 37 }, token);
    expect(tooLong.body.result?.isError ?? Boolean(tooLong.body.error)).toBe(true);
  });

  it("serves the TaskStatus widget as a ui:// resource", async () => {
    const { body } = await mcp("resources/read", { uri: WIDGETS.taskStatus.uri }, bearer(token));
    expect(body.result.contents[0].mimeType).toBe("text/html;profile=mcp-app");
    expect(body.result.contents[0].text).toContain("<div id=\"root\">");
  });
});

describe.skipIf(!hasTestDb)("step 14 Tasks backed by the report Workflow (with the test database)", () => {
  let clientId = "";
  let ali: TestUser, bea: TestUser;
  let orgA = "", orgB = "";
  let tokenA = "", tokenB = "";

  beforeAll(async () => {
    clientId = await registerClient();
    ali = await signUp("TaskAli");
    bea = await signUp("TaskBea");
    orgA = await companyOf(ali.userId);
    orgB = await companyOf(bea.userId);
    await insertFixture(orgA);
    await insertFixture(orgB);
    tokenA = await connect(ali, clientId);
    tokenB = await connect(bea, clientId);
  });

  it("returns a task handle at once, and tasks/get goes from working to completed with the report as the result", async () => {
    const { taskId, instance, wf, created } = await startTask(tokenA, { from: "2026-01", months: 12 });
    try {
      expect(created).toMatchObject({ status: "working", ttlMs: null });
      expect(created.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      await instance.waitForStepResult({ name: "save report" });
      const done = (await tasksGet(taskId, tokenA)).body.result;
      expect(done.status).toBe("completed");
      expect(done.taskId).toBe(taskId);
      expect(done.result.structuredContent.report).toMatchObject({ orders: 3, revenue: 28_800, months_covered: 12 });
      expect(done.result.content[0].text).toContain("waiting for an admin to approve");
      // The step 13 fallback tools see the same run.
      const status = (await callTool("get_report_status", { run_id: taskId }, bearer(tokenA))).body.result.structuredContent.runs[0];
      expect(status).toMatchObject({ status: "awaiting_approval", from: "2026-01", months: 12 });
    } finally {
      await wf.dispose();
    }
  });

  it("an 18-month report waits in input_required with a form, and continues after tasks/update says yes", async () => {
    const { taskId, instance, wf } = await startTask(tokenA, { from: "2025-07", months: 18 });
    try {
      expect(await instance.waitForStepResult({ name: "ask to confirm" })).toBe(3); // the fixture's 3 orders fall in the period
      const waiting = (await tasksGet(taskId, tokenA)).body.result;
      expect(waiting.status).toBe("input_required");
      const form = waiting.inputRequests[CONFIRM_KEY];
      expect(form.method).toBe("elicitation/create");
      expect(form.params.message).toContain("18 months from 2025-07 (3 orders)");
      expect(form.params.requestedSchema.properties.confirm.type).toBe("boolean");

      const ok = await tasksUpdate(taskId, YES, tokenA);
      expect(ok.body.error).toBeUndefined();
      await instance.waitForStepResult({ name: "save report" });
      const done = (await tasksGet(taskId, tokenA)).body.result;
      expect(done.status).toBe("completed");
      expect(done.result.structuredContent.report).toMatchObject({ orders: 3, months_covered: 18, from: "2025-07" });
      expect(done.result.structuredContent.report.months).toHaveLength(18);
    } finally {
      await wf.dispose();
    }
  });

  it("saying no cancels the task", async () => {
    const { taskId, instance, wf } = await startTask(tokenA, { from: "2025-01", months: 24 });
    try {
      await instance.waitForStepResult({ name: "ask to confirm" });
      await tasksUpdate(taskId, { action: "decline" }, tokenA);
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "cancelled" });
      const t = (await tasksGet(taskId, tokenA)).body.result;
      expect(t.status).toBe("cancelled");
      expect(t.statusMessage).toContain("chose not to build");
    } finally {
      await wf.dispose();
    }
  });

  it("no answer within a day cancels the task", async () => {
    const { taskId, instance, wf } = await startTask(tokenA, { from: "2025-01", months: 24 }, async (m) => {
      await m.forceEventTimeout({ name: "wait for confirmation" });
    });
    try {
      await instance.waitForStatus("complete");
      const t = (await tasksGet(taskId, tokenA)).body.result;
      expect(t.status).toBe("cancelled");
      expect(t.statusMessage).toContain("Nobody confirmed");
    } finally {
      await wf.dispose();
    }
  });

  it("authority at run time: the user is REMOVED while the task waits in input_required, so it is cancelled, not continued", async () => {
    const owner = await signUp("TaskOwner");
    const org = await companyOf(owner.userId);
    await insertFixture(org);
    const clerk = await signUp("TaskClerk");
    await addMember(org, clerk.userId, "member");
    await setActiveCompany(clerk, org);
    const clerkToken = await connect(clerk, clientId);
    const { taskId, instance, wf } = await startTask(clerkToken, { from: "2025-01", months: 24 });
    try {
      await instance.waitForStepResult({ name: "ask to confirm" });
      await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?`).bind(clerk.userId, org).run();
      // The removed user can't answer any more: the request itself is refused.
      const late = await tasksUpdate(taskId, YES, clerkToken);
      expect(late.status === 403 || Boolean(late.body.error)).toBe(true);
      // And an answer that was already on its way (sent just before the
      // removal) is checked on arrival: the user is gone, so it is cancelled.
      await instance.modify(async (m) => {
        await m.mockEvent({ type: CONFIRM_EVENT, payload: { userId: clerk.userId, accept: true, requestId: "sent-before-removal" } });
      });
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "cancelled" });
      const t = (await tasksGet(taskId, await connect(owner, clientId))).body.result;
      expect(t.status).toBe("cancelled");
      expect(t.statusMessage).toContain("no longer a member");
    } finally {
      await wf.dispose();
    }
  });

  it("only the person who started the task can answer it, even an admin of the same company can't", async () => {
    const owner = await signUp("TaskOwner2");
    const org = await companyOf(owner.userId);
    await insertFixture(org);
    const clerk = await signUp("TaskClerk2");
    await addMember(org, clerk.userId, "member");
    await setActiveCompany(clerk, org);
    const { taskId, instance, wf } = await startTask(await connect(clerk, clientId), { from: "2025-01", months: 24 });
    try {
      await instance.waitForStepResult({ name: "ask to confirm" });
      const other = await tasksUpdate(taskId, YES, await connect(owner, clientId));
      expect(other.body.error.message).toContain("Only the person who started");
      expect((await tasksGet(taskId, await connect(owner, clientId))).body.result.status).toBe("input_required");
    } finally {
      await wf.dispose();
    }
  });

  it("tasks/cancel terminates the Workflow run, and a finished task can't be cancelled", async () => {
    const { taskId, instance, wf } = await startTask(tokenA, { from: "2025-01", months: 24 });
    try {
      await instance.waitForStepResult({ name: "ask to confirm" });
      const res = await tasksCancel(taskId, tokenA);
      expect(res.body.error).toBeUndefined();
      await instance.waitForStatus("terminated");
      const engine = await (await env.SALES_REPORT.get(taskId)).status();
      expect(engine.status).toBe("terminated");
      const t = (await tasksGet(taskId, tokenA)).body.result;
      expect(t.status).toBe("cancelled");
      const again = await tasksCancel(taskId, tokenA);
      expect(again.body.error.message).toContain("already cancelled");
    } finally {
      await wf.dispose();
    }
  });

  it("tenant isolation: another company's task id is refused by tasks/get, tasks/update and tasks/cancel", async () => {
    const { taskId, instance, wf } = await startTask(tokenA, { from: "2025-01", months: 24 });
    try {
      await instance.waitForStepResult({ name: "ask to confirm" });
      const made = await tasksGet(crypto.randomUUID(), tokenB);
      for (const res of [await tasksGet(taskId, tokenB), await tasksUpdate(taskId, YES, tokenB), await tasksCancel(taskId, tokenB)]) {
        expect(res.body.result).toBeUndefined();
        // The same answer as for a made-up id: B learns nothing about A.
        expect(res.body.error.message).toBe(made.body.error.message);
        expect(JSON.stringify(res.body)).not.toContain(orgA);
      }
      expect((await tasksGet(taskId, tokenA)).body.result.status).toBe("input_required");
      const engine = await (await env.SALES_REPORT.get(taskId)).status();
      expect(engine.status).not.toBe("terminated");
    } finally {
      await wf.dispose();
    }
  });

  it("fallback without Tasks: a long period asks first (nothing started), then confirm_large starts it without waiting", async () => {
    const before = await runCount(orgA);
    const ask = await callTool("generate_sales_report", { from: "2025-07", months: 18 }, bearer(tokenA));
    expect(ask.body.result.isError).toBeFalsy();
    expect(text(ask.body)).toContain("18 months from 2025-07 (3 orders)");
    expect(text(ask.body)).toContain("confirm_large: true");
    expect(await runCount(orgA)).toBe(before);

    const wf = await introspectWorkflow(env.SALES_REPORT);
    try {
      const go = await callTool("generate_sales_report", { from: "2025-07", months: 18, confirm_large: true }, bearer(tokenA));
      expect(go.body.result.resultType).toBe("complete"); // a normal result, not a task
      const runId = go.body.result.structuredContent.run_id as string;
      const [instance] = await wf.get();
      await instance.waitForStepResult({ name: "save report" });
      const status = (await callTool("get_report_status", { run_id: runId }, bearer(tokenA))).body.result.structuredContent.runs[0];
      expect(status).toMatchObject({ status: "awaiting_approval", months: 18 });
    } finally {
      await wf.dispose();
    }
  });
});
