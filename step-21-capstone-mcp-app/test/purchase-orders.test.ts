import { env, introspectWorkflow, introspectWorkflowInstance } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { callTool, confirmedCall } from "./mcp-client";
import { addMember, asCompany, companyOf, hasTestDb, insertFixture, onHand, removeFromCompany, setRole } from "./helpers";
import { bearer, connect, registerClient, setActiveCompany, signUp, type TestUser } from "./oauth-helper";
import {
  checkOrder,
  DECISION_EVENT,
  DELIVERY_EVENT,
  isDecision,
  isDelivery,
  isPoParams,
  MAX_REMINDERS,
  receiveOrder,
  type PoParams,
} from "../src/purchase-orders";

// The purchase-order approval Workflow (extra 1). The Workflows test helpers
// let a test watch a real run step by step, send events, and make a wait
// time out, without waiting real days.
const text = (body: any) => body.result?.content?.[0]?.text ?? JSON.stringify(body);

type Configure = Parameters<Awaited<ReturnType<typeof introspectWorkflow>>["modifyAll"]>[0];

/** The order's row, read as the owner (for checks only). */
async function poRow(orgId: string, poRef: string) {
  return asCompany(orgId, async (q) => (await q(`select * from purchase_orders where org_id = $1 and po_ref = $2`, [orgId, poRef])).rows[0]);
}

/** Creates a 10 x TAPE-48 order through the tool and returns its ref, run id and watched instance. */
async function createWatched(token: string, configure?: Configure) {
  const wf = await introspectWorkflow(env.PO_WORKFLOW);
  if (configure) await wf.modifyAll(configure);
  const res = await callTool("create_purchase_order", { supplier: "Karachi Packaging", lines: [{ sku: "TAPE-48", quantity: 10 }] }, bearer(token));
  expect(res.body.result.isError, text(res.body)).toBeFalsy();
  const poRef = res.body.result.structuredContent.po_ref as string;
  const [instance] = await wf.get();
  return { poRef, instance, wf };
}

describe("purchase-order payload checks (unit)", () => {
  it("refuses Workflow params, decisions and deliveries with a bad shape", () => {
    const ok: PoParams = { envelope: { orgId: "org1", userId: "u1", requestId: "r" }, runId: crypto.randomUUID(), poRef: "PO-0001" };
    expect(isPoParams(ok)).toBe(true);
    expect(isPoParams({ ...ok, runId: "x" })).toBe(false);
    expect(isPoParams({ ...ok, poRef: "PO-1; drop" })).toBe(false);
    expect(isPoParams({ ...ok, envelope: { ...ok.envelope, orgId: "org:1;drop" } })).toBe(false);
    expect(isDecision({ decision: "approve", userId: "u1", requestId: "r", note: null })).toBe(true);
    expect(isDecision({ decision: "maybe", userId: "u1", requestId: "r", note: null })).toBe(false);
    expect(isDecision({ decision: "approve", userId: "u1", requestId: "r", note: "x".repeat(501) })).toBe(false);
    expect(isDelivery({ userId: "u1", requestId: "r" })).toBe(true);
    expect(isDelivery({ userId: 5 })).toBe(false);
  });
});

describe.skipIf(!hasTestDb)("purchase-order Workflow (with the test database)", () => {
  let clientId = "";
  let boss: TestUser, rival: TestUser;
  let orgA = "", orgB = "";
  let bossToken = "", rivalToken = "";

  beforeAll(async () => {
    clientId = await registerClient();
    boss = await signUp("PoBoss");
    rival = await signUp("PoRival");
    orgA = await companyOf(boss.userId);
    orgB = await companyOf(rival.userId);
    await insertFixture(orgA);
    await insertFixture(orgB, " (B)");
    bossToken = await connect(boss, clientId);
    rivalToken = await connect(rival, clientId);
  });

  it("happy path: create, approve (typed APPROVE), confirm delivery, stock goes up once", async () => {
    const before = await onHand(orgA, "TAPE-48");
    const { poRef, instance, wf } = await createWatched(bossToken);
    try {
      expect((await poRow(orgA, poRef)).status).toBe("pending_approval");
      await instance.waitForStepResult({ name: "check the order" });

      // The first call only asks for the word; nothing is sent yet.
      const ask = await callTool("approve_purchase_order", { po_ref: poRef }, bearer(bossToken));
      expect(ask.body.result.structuredContent).toMatchObject({ confirmationRequired: true, confirmWord: "APPROVE", sent: false });
      const ok = await confirmedCall("approve_purchase_order", { po_ref: poRef, note: "urgent" }, bearer(bossToken));
      expect(ok.body.result.structuredContent).toMatchObject({ po_ref: poRef, decision: "approve", sent: true });
      expect(await instance.waitForStepResult({ name: "apply decision 1" })).toBe("approved");
      expect(await poRow(orgA, poRef)).toMatchObject({ status: "approved", decided_by: boss.userId, decision_note: "urgent" });
      expect(await onHand(orgA, "TAPE-48")).toBe(before); // approved is not received

      const got = await callTool("confirm_delivery", { po_ref: poRef }, bearer(bossToken));
      expect(got.body.result.isError, text(got.body)).toBeFalsy();
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "received" });
      expect(await onHand(orgA, "TAPE-48")).toBe(before + 10);
      expect((await poRow(orgA, poRef)).status).toBe("received");

      // Confirming again is refused, and a replayed receive step adds nothing.
      const again = await callTool("confirm_delivery", { po_ref: poRef }, bearer(bossToken));
      expect(text(again.body)).toContain("is received");
      const row = await poRow(orgA, poRef);
      const params: PoParams = { envelope: { orgId: orgA, userId: boss.userId, requestId: "replay" }, runId: row.run_id, poRef };
      expect(await receiveOrder(env, params, { userId: boss.userId, requestId: "replay" })).toBe("ignored");
      expect(await onHand(orgA, "TAPE-48")).toBe(before + 10);
    } finally {
      await wf.dispose();
    }
  });

  it("reject: the order closes, no stock changes, and it can't be approved later", async () => {
    const before = await onHand(orgA, "TAPE-48");
    const { poRef, instance, wf } = await createWatched(bossToken);
    try {
      await instance.waitForStepResult({ name: "check the order" });
      const res = await confirmedCall("reject_purchase_order", { po_ref: poRef, note: "too expensive" }, bearer(bossToken));
      expect(res.body.result.structuredContent).toMatchObject({ decision: "reject", sent: true });
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "rejected" });
      expect(await poRow(orgA, poRef)).toMatchObject({ status: "rejected", decision_note: "too expensive" });
      const late = await callTool("approve_purchase_order", { po_ref: poRef }, bearer(bossToken));
      expect(text(late.body)).toContain("is rejected");
      expect(await onHand(orgA, "TAPE-48")).toBe(before);
    } finally {
      await wf.dispose();
    }
  });

  it("staff can create and confirm, but can't approve (403)", async () => {
    const clerk = await signUp("PoClerk");
    await addMember(orgA, clerk.userId, "member");
    await setActiveCompany(clerk, orgA);
    const clerkToken = await connect(clerk, clientId);
    const { poRef, instance, wf } = await createWatched(clerkToken);
    try {
      await instance.waitForStepResult({ name: "check the order" });
      const res = await callTool("approve_purchase_order", { po_ref: poRef }, bearer(clerkToken));
      expect(res.body.result.isError).toBe(true);
      expect(text(res.body)).toContain("403");
      expect((await poRow(orgA, poRef)).status).toBe("pending_approval");
    } finally {
      await wf.dispose();
    }
  });

  it("authority at run time: a manager DEMOTED after pressing approve is ignored; a real manager still can", async () => {
    const manager = await signUp("PoManager");
    await addMember(orgA, manager.userId, "admin");
    const { poRef, instance, wf } = await createWatched(bossToken);
    try {
      await instance.waitForStepResult({ name: "check the order" });
      // The manager pressed approve while an admin (this is the payload the
      // tool sends) and was demoted before the Workflow applied it.
      await setRole(orgA, manager.userId, "member");
      await instance.modify(async (m) => {
        await m.mockEvent({ type: DECISION_EVENT, payload: { decision: "approve", userId: manager.userId, requestId: "while-admin", note: null } });
      });
      expect(await instance.waitForStepResult({ name: "apply decision 1" })).toBe("ignored");
      expect((await poRow(orgA, poRef)).status).toBe("pending_approval");

      const ok = await confirmedCall("approve_purchase_order", { po_ref: poRef }, bearer(bossToken));
      expect(ok.body.result.structuredContent.sent).toBe(true);
      expect(await instance.waitForStepResult({ name: "apply decision 2" })).toBe("approved");
      expect((await poRow(orgA, poRef)).decided_by).toBe(boss.userId);
    } finally {
      await wf.dispose();
    }
  });

  it("authority at run time: a staff member REMOVED before the goods arrive can't receive them", async () => {
    const before = await onHand(orgA, "TAPE-48");
    const porter = await signUp("PoPorter");
    await addMember(orgA, porter.userId, "member");
    const { poRef, instance, wf } = await createWatched(bossToken);
    try {
      await instance.waitForStepResult({ name: "check the order" });
      await confirmedCall("approve_purchase_order", { po_ref: poRef }, bearer(bossToken));
      expect(await instance.waitForStepResult({ name: "apply decision 1" })).toBe("approved");
      await removeFromCompany(orgA, porter.userId);
      await instance.modify(async (m) => {
        await m.mockEvent({ type: DELIVERY_EVENT, payload: { userId: porter.userId, requestId: "after-removal" } });
      });
      expect(await instance.waitForStepResult({ name: "receive 1" })).toBe("ignored");
      expect(await onHand(orgA, "TAPE-48")).toBe(before);
      expect((await poRow(orgA, poRef)).status).toBe("approved");
    } finally {
      await wf.dispose();
    }
  });

  it("authority at run time: if the CREATOR has left, the check cancels the order", async () => {
    const leaver = await signUp("PoLeaver");
    await addMember(orgA, leaver.userId, "member");
    await setActiveCompany(leaver, orgA);
    const { poRef, instance, wf } = await createWatched(await connect(leaver, clientId));
    try {
      await instance.waitForStepResult({ name: "check the order" });
      await removeFromCompany(orgA, leaver.userId);
      // A restarted run re-runs the check against the roles of NOW.
      const row = await poRow(orgA, poRef);
      const params: PoParams = { envelope: { orgId: orgA, userId: leaver.userId, requestId: "restart" }, runId: row.run_id, poRef };
      expect(await checkOrder(env, params)).toEqual({ ok: false, status: "refused" });
      const after = await poRow(orgA, poRef);
      expect(after.status).toBe("rejected");
      expect(after.status_reason).toContain("no longer a member");
      const late = await confirmedCall("approve_purchase_order", { po_ref: poRef }, bearer(bossToken));
      expect(text(late.body)).toContain("is rejected");
    } finally {
      await wf.dispose();
    }
  });

  it("no decision in time: the order expires", async () => {
    const { poRef, instance, wf } = await createWatched(bossToken, async (m) => {
      await m.forceEventTimeout({ name: "wait for decision 1" });
    });
    try {
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "expired" });
      const row = await poRow(orgA, poRef);
      expect(row.status).toBe("expired");
      expect(row.status_reason).toContain("No manager approved");
    } finally {
      await wf.dispose();
    }
  });

  it(`no delivery: ${MAX_REMINDERS} reminders are recorded, then the order expires with no stock added`, async () => {
    const before = await onHand(orgA, "TAPE-48");
    const { poRef, instance, wf } = await createWatched(bossToken, async (m) => {
      await m.disableRetryDelays();
      for (let i = 1; i <= MAX_REMINDERS; i++) await m.forceEventTimeout({ name: `wait for delivery ${i}` });
    });
    try {
      await instance.waitForStepResult({ name: "check the order" });
      await confirmedCall("approve_purchase_order", { po_ref: poRef }, bearer(bossToken));
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "expired" });
      const row = await poRow(orgA, poRef);
      expect(row).toMatchObject({ status: "expired", reminders_sent: MAX_REMINDERS });
      expect(row.status_reason).toContain(`after ${MAX_REMINDERS} reminders`);
      expect(await onHand(orgA, "TAPE-48")).toBe(before);
    } finally {
      await wf.dispose();
    }
  });

  it("tenant isolation: B can't see, approve or receive A's order, and forged params can't touch it", async () => {
    const { poRef, instance, wf } = await createWatched(bossToken);
    let runId = "";
    try {
      await instance.waitForStepResult({ name: "check the order" });
      runId = (await poRow(orgA, poRef)).run_id;
      // B has no order with A's number yet, so every call says "No purchase order".
      for (const tool of ["get_purchase_order", "confirm_delivery"]) {
        const res = await callTool(tool, { po_ref: poRef }, bearer(rivalToken));
        expect(res.body.result.isError, tool).toBe(true);
        expect(text(res.body), tool).toContain("No purchase order");
      }
      const steal = await confirmedCall("approve_purchase_order", { po_ref: poRef }, bearer(rivalToken));
      expect(steal.body.result.isError).toBe(true);
      const list = await callTool("list_purchase_orders", {}, bearer(rivalToken));
      expect(JSON.stringify(list.body)).not.toContain("Karachi Packaging\"");
      expect((await poRow(orgA, poRef)).status).toBe("pending_approval");
    } finally {
      await wf.dispose();
    }

    // A forged run: A's run id and order number inside B's envelope. It finds
    // no row in B, stops as invalid, and leaves A's order untouched.
    const forgedId = crypto.randomUUID();
    const forged = await introspectWorkflowInstance(env.PO_WORKFLOW, forgedId);
    try {
      await env.PO_WORKFLOW.create({ id: forgedId, params: { envelope: { orgId: orgB, userId: rival.userId, requestId: "forged" }, runId, poRef } });
      await forged.waitForStatus("complete");
      expect(await forged.getOutput()).toEqual({ status: "invalid" });
      expect((await poRow(orgA, poRef)).status).toBe("pending_approval");
      expect(await poRow(orgB, poRef)).toBeUndefined();
    } finally {
      await forged.dispose();
    }
  });
});
