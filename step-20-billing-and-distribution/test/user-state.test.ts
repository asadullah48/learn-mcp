import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { callTool, confirmedCall } from "./mcp-client";
import { addMember, companyOf, hasTestDb, insertFixture } from "./helpers";
import { bearer, connect, registerClient, setActiveCompany, signUp, type TestUser } from "./oauth-helper";
import { tenantObjectName } from "../src/tenant";
import { DRAFT_TTL_MS, RATE_LIMIT, RATE_WINDOW_MS, type UserState } from "../src/user-state";

// Step 11: the UserState Durable Object (draft order + rate limit).
const stubFor = (orgId: string, userId: string) => env.USER_STATE.getByName(tenantObjectName({ orgId, userId }));
const text = (body: any) => body.result?.content?.[0]?.text ?? JSON.stringify(body);

describe("step 11 UserState object (unit)", () => {
  it("names objects from company AND user: the same user id in two companies gets two objects", async () => {
    expect(tenantObjectName({ orgId: "orgA", userId: "u1" })).toBe("org:orgA:user:u1");
    expect(tenantObjectName({ orgId: "orgB", userId: "u1" })).toBe("org:orgB:user:u1");
    await stubFor("orgA", "u1").addToDraft({ customer: "Ali Store", product: "Tape", quantity: 2 });
    expect((await stubFor("orgA", "u1").getDraft())?.items).toEqual([{ product: "Tape", quantity: 2 }]);
    expect(await stubFor("orgB", "u1").getDraft()).toBeNull();
  });

  it(`allows exactly ${RATE_LIMIT} truly simultaneous write calls per minute`, async () => {
    const stub = stubFor("orgRate", "u1");
    const results = await Promise.all(Array.from({ length: RATE_LIMIT + 5 }, () => stub.takeWriteToken()));
    expect(results.filter((r) => r.allowed)).toHaveLength(RATE_LIMIT);
    const refused = results.filter((r) => !r.allowed);
    expect(refused).toHaveLength(5);
    for (const r of refused) expect(r.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    // Another user (and the same user in another company) has a separate limit.
    expect((await stubFor("orgRate", "u2").takeWriteToken()).allowed).toBe(true);
    expect((await stubFor("orgOther", "u1").takeWriteToken()).allowed).toBe(true);
  });

  it("the window slides: calls older than one minute no longer count", async () => {
    const stub = stubFor("orgSlide", "u1");
    const t0 = 1_000_000;
    for (let i = 0; i < RATE_LIMIT; i++) expect((await stub.takeWriteToken(t0 + i)).allowed).toBe(true);
    const blocked = await stub.takeWriteToken(t0 + 30_000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBe(30);
    expect((await stub.takeWriteToken(t0 + RATE_WINDOW_MS + 1)).allowed).toBe(true);
  });

  it("adding the same product again increases its quantity; limits return a clear error", async () => {
    const stub = stubFor("orgDraft", "u1");
    await stub.addToDraft({ product: "Tape", quantity: 3 });
    const res = await stub.addToDraft({ product: "tape", quantity: 2 });
    expect("draft" in res && res.draft.items).toEqual([{ product: "Tape", quantity: 5 }]);
    const tooMany = await stub.addToDraft({ product: "Tape", quantity: 9999 });
    expect("error" in tooMany && tooMany.error).toMatch(/more than 10000/);
  });

  it("the alarm clears a draft left untouched for a day, and keeps a newer one", async () => {
    const stale = stubFor("orgAlarm", "u1");
    await stale.addToDraft({ product: "Tape" }, Date.now() - DRAFT_TTL_MS - 1000);
    expect(await runDurableObjectAlarm(stale)).toBe(true);
    expect(await stale.getDraft()).toBeNull();

    const fresh = stubFor("orgAlarm", "u2");
    await fresh.addToDraft({ product: "Tape" });
    // Fire the alarm early (as if a change raced it): the fresh draft stays and a new alarm is set.
    await runInDurableObject(fresh, async (instance: UserState) => {
      await instance.alarm();
    });
    expect(await fresh.getDraft()).not.toBeNull();
    const alarm = await runInDurableObject(fresh, (_i: UserState, state) => state.storage.getAlarm());
    expect(alarm).toBeGreaterThan(Date.now());
  });

  it("clearDraft(onlyIfUpdatedAt) keeps a draft that changed in the meantime", async () => {
    const stub = stubFor("orgRace", "u1");
    const first = await stub.addToDraft({ product: "Tape" }, 1000);
    const readAt = "draft" in first ? first.draft.updatedAt : 0;
    await stub.addToDraft({ product: "Cold Box" }, 2000);
    expect(await stub.clearDraft(readAt)).toBe(false);
    expect((await stub.getDraft())?.items).toHaveLength(2);
  });
});

describe("step 11 draft tools and rate limit through /mcp (no database needed)", () => {
  let clientId = "";
  let ali: TestUser;
  let token = "";
  beforeAll(async () => {
    clientId = await registerClient();
    ali = await signUp("Drafter");
    token = await connect(ali, clientId);
  });

  it("builds a draft over several calls, shows it, and clears it", async () => {
    await callTool("add_to_draft", { customer: "Ali Store" }, bearer(token));
    await callTool("add_to_draft", { product: "Tape", quantity: 4 }, bearer(token));
    const view = await callTool("view_draft", {}, bearer(token));
    expect(view.body.result.structuredContent.draft).toMatchObject({ customer: "Ali Store", items: [{ product: "Tape", quantity: 4 }] });
    expect(text(view.body)).toContain("4 x Tape");
    const cleared = await confirmedCall("clear_draft", {}, bearer(token));
    expect(cleared.body.result.structuredContent.cleared).toBe(true);
    expect((await callTool("view_draft", {}, bearer(token))).body.result.structuredContent.draft).toBeNull();
  });

  it("add_to_draft takes no object name, company or user id", async () => {
    await callTool("add_to_draft", { product: "Tape", org_id: "someone-else", user_id: "x", name: "org:x:user:y" }, bearer(token));
    const company = await companyOf(ali.userId);
    expect((await stubFor(company, ali.userId).getDraft())?.items).toEqual([{ product: "Tape", quantity: 1 }]);
    expect(await stubFor("someone-else", "x").getDraft()).toBeNull();
    await confirmedCall("clear_draft", {}, bearer(token));
  });

  it("submit_draft refuses an empty draft with a clear next step", async () => {
    const res = await callTool("submit_draft", {}, bearer(token));
    expect(res.body.result.isError).toBe(true);
    expect(text(res.body)).toContain("add_to_draft");
  });

  it("the same person in two companies has two separate drafts", async () => {
    const owner = await signUp("Owner");
    const orgB = await companyOf(owner.userId);
    const orgA = await companyOf(ali.userId);
    await addMember(orgB, ali.userId, "member");
    await callTool("add_to_draft", { product: "A-only product" }, bearer(token));
    await setActiveCompany(ali, orgB);
    const tokenInB = await connect(ali, clientId);
    const inB = await callTool("view_draft", {}, bearer(tokenInB));
    expect(inB.body.result.structuredContent.draft).toBeNull();
    expect((await stubFor(orgA, ali.userId).getDraft())?.items[0].product).toBe("A-only product");
    await setActiveCompany(ali, orgA);
    await confirmedCall("clear_draft", {}, bearer(token));
  });

  it(`the ${RATE_LIMIT + 1}th write call in a minute is refused with a recoverable error; reads still work`, async () => {
    const user = await signUp("Spammer");
    const t = await connect(user, clientId);
    for (let i = 0; i < RATE_LIMIT; i++) {
      const ok = await confirmedCall("clear_draft", {}, bearer(t));
      expect(ok.body.result.isError, `call ${i + 1}`).toBeFalsy();
    }
    const refused = await callTool("add_to_draft", { product: "Tape" }, bearer(t));
    expect(refused.body.result.isError).toBe(true);
    expect(text(refused.body)).toMatch(/Rate limit reached.*Nothing was changed\. Wait \d+ seconds/);
    // Read tools are not limited, and another user is not affected.
    expect((await callTool("view_draft", {}, bearer(t))).body.result.isError).toBeFalsy();
    expect((await confirmedCall("clear_draft", {}, bearer(token))).body.result.isError).toBeFalsy();
  });
});

describe.skipIf(!hasTestDb)("step 11 submit_draft (with the test database)", () => {
  let token = "";
  beforeAll(async () => {
    const user = await signUp("Submitter");
    await insertFixture(await companyOf(user.userId));
    token = await connect(user, await registerClient());
  });

  it("a bad product name fails the submit and keeps the draft to fix", async () => {
    await callTool("add_to_draft", { customer: "Ali Store", city: "Lahore", product: "No Such Thing" }, bearer(token));
    const res = await callTool("submit_draft", {}, bearer(token));
    expect(res.body.result.isError).toBe(true);
    expect(text(res.body)).toContain("No product named");
    expect((await callTool("view_draft", {}, bearer(token))).body.result.structuredContent.draft.items).toHaveLength(1);
    await confirmedCall("clear_draft", {}, bearer(token));
  });

  it("submits a draft built over several calls as one order in Neon, then clears it", async () => {
    await callTool("add_to_draft", { customer: "Bilal Mart" }, bearer(token));
    await callTool("add_to_draft", { product: "Tape", quantity: 2 }, bearer(token));
    await callTool("add_to_draft", { product: "Cold Box", quantity: 1 }, bearer(token));
    await callTool("add_to_draft", { product: "Tape", quantity: 1 }, bearer(token));
    const res = await callTool("submit_draft", {}, bearer(token));
    expect(res.body.result.isError).toBeFalsy();
    const order = res.body.result.structuredContent;
    expect(order.customer).toBe("Bilal Mart");
    expect(order.lines.map((l: { product: string; quantity: number }) => [l.product, l.quantity]).sort()).toEqual([
      ["Cold Box", 1],
      ["Tape", 3],
    ]);
    expect(text(res.body)).toContain("The draft was cleared.");
    expect((await callTool("view_draft", {}, bearer(token))).body.result.structuredContent.draft).toBeNull();
    const list = await callTool("list_orders", { customer: "Bilal", limit: 5 }, bearer(token));
    expect(list.body.result.structuredContent.orders.map((o: { order_ref: string }) => o.order_ref)).toContain(order.order_ref);
  });
});
