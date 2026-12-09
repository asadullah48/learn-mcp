import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { callTool, mcp, TEST_ORIGIN } from "./mcp-client";
import { addMember, companyOf, connectAs, hasTestDb, insertFixture } from "./helpers";
import { processImportMessage, type ImportMessage } from "../src/imports";
import { checkRun, type ReportParams } from "../src/reports";
import { bearer, connect, registerClient, setActiveCompany, signUp, type TestUser } from "./oauth-helper";
import { billingFor, planChangeFromEvent, PLANS } from "../src/billing";
import { monthOf, type CompanyBilling } from "../src/company-billing";
import { checkoutForm, createCheckoutLink, stripeSignature, StripeError, StripeEvent, verifyWebhook } from "../src/stripe";
import migration from "../db/migrations/0014_billing.sql?raw";

// Step 20: plans, the monthly limit on every tool call, and the Stripe webhook.
// None of these need the test database or a Stripe account.

const SECRET = "whsec_test_only_0123456789abcdef"; // the same test-only value as vitest.config.ts
const text = (body: any) => body.result?.content?.[0]?.text ?? JSON.stringify(body);

async function postWebhook(event: unknown, secret = SECRET, at = Math.floor(Date.now() / 1000)) {
  const body = JSON.stringify(event);
  const signature = `t=${at},v1=${await stripeSignature(body, secret, at)}`;
  return exports.default.fetch(`${TEST_ORIGIN}/stripe/webhook`, { method: "POST", headers: { "stripe-signature": signature }, body });
}

const checkoutCompleted = (id: string, orgId: string, plan = "pro") => ({
  id,
  type: "checkout.session.completed",
  data: { object: { customer: "cus_Test123", payment_status: "paid", metadata: { org_id: orgId, plan } } },
});

let clientId = "";
let ali: TestUser;
let bea: TestUser;
let orgA = "";
let orgB = "";
let tokenA = "";
let tokenB = "";

beforeAll(async () => {
  clientId = await registerClient();
  ali = await signUp("Payer");
  bea = await signUp("Other");
  orgA = await companyOf(ali.userId);
  orgB = await companyOf(bea.userId);
  tokenA = await connect(ali, clientId);
  tokenB = await connect(bea, clientId);
});

describe("step 20 plans and metering (no database needed)", () => {
  it("a company at its monthly limit is refused before the tool runs; get_my_plan still works", async () => {
    const user = await signUp("Busy");
    const org = await companyOf(user.userId);
    const token = await connect(user, clientId);
    const limit = PLANS.free.monthlyToolCalls;
    await runInDurableObject(billingFor(env, { orgId: org }), (_o: CompanyBilling, state) =>
      state.storage.put("billing", { plan: "free", status: "active", stripeCustomerId: null, month: monthOf(Date.now()), used: limit }),
    );
    const refused = await callTool("view_draft", {}, bearer(token));
    expect(refused.body.result.isError).toBe(true);
    expect(refused.body.result.structuredContent.refused).toBe("monthly_limit");
    expect(text(refused.body)).toContain("Monthly limit reached");
    // The refused call was not counted, and the plan tool is free to call.
    const plan = await callTool("get_my_plan", {}, bearer(token));
    expect(plan.body.result.isError).toBeFalsy();
    expect(plan.body.result.structuredContent).toMatchObject({ plan: "free", used: limit, limit });
  });

  it("one company's calls are never counted against another company", async () => {
    const before = await billingFor(env, { orgId: orgB }).getSnapshot();
    for (let i = 0; i < 3; i++) expect((await callTool("view_draft", {}, bearer(tokenA))).body.result.isError).toBeFalsy();
    expect((await billingFor(env, { orgId: orgA }).getSnapshot()).used).toBeGreaterThanOrEqual(3);
    expect((await billingFor(env, { orgId: orgB }).getSnapshot()).used).toBe(before.used);
    // And B's plan tool reports B's own count, not A's.
    const b = await callTool("get_my_plan", {}, bearer(tokenB));
    expect(b.body.result.structuredContent.used).toBe(before.used);
  });

  it("truly simultaneous calls can't pass the limit", async () => {
    const stub = billingFor(env, { orgId: "orgRace" });
    const limit = PLANS.free.monthlyToolCalls;
    await runInDurableObject(stub, (_o: CompanyBilling, state) =>
      state.storage.put("billing", { plan: "free", status: "active", stripeCustomerId: null, month: monthOf(Date.now()), used: limit - 5 }),
    );
    const results = await Promise.all(Array.from({ length: 20 }, () => stub.meter()));
    expect(results.filter((r) => r.allowed)).toHaveLength(5);
    expect((await stub.getSnapshot()).used).toBe(limit);
  });

  it("a new month starts a new count", async () => {
    const stub = billingFor(env, { orgId: "orgMonths" });
    const dec = Date.UTC(2026, 11, 31, 23, 59);
    await stub.meter(dec);
    await stub.meter(dec);
    const jan = await stub.meter(Date.UTC(2027, 0, 1, 0, 1));
    expect(jan).toMatchObject({ allowed: true, month: "2027-01", used: 1, resetsOn: "2027-02-01" });
  });

  it("the plans in the migration match the plans in the code", () => {
    for (const [id, p] of Object.entries(PLANS)) {
      expect(migration, id).toContain(`('${id}', '${p.title}', ${p.monthlyToolCalls}, ${p.priceUsdMonth})`);
    }
  });
});

describe("step 20 Stripe webhook (no database needed)", () => {
  it("a bad, missing or old signature gets 401 and changes nothing", async () => {
    const event = checkoutCompleted("evt_badsig1", orgB);
    expect((await postWebhook(event, "whsec_someone_else")).status).toBe(401);
    expect((await postWebhook(event, SECRET, Math.floor(Date.now() / 1000) - 600)).status).toBe(401);
    const unsigned = await exports.default.fetch(`${TEST_ORIGIN}/stripe/webhook`, { method: "POST", body: JSON.stringify(event) });
    expect(unsigned.status).toBe(401);
    expect((await billingFor(env, { orgId: orgB }).getSnapshot()).plan).toBe("free");
  });

  it("a replayed event changes nothing the second time", async () => {
    const first = await postWebhook(checkoutCompleted("evt_replay1", orgA, "pro"));
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ duplicate: false, plan: "pro" });
    const again = await postWebhook(checkoutCompleted("evt_replay1", orgA, "pro"));
    expect(await again.json()).toMatchObject({ duplicate: true });

    // The subscription ends: back to free. Replaying the old upgrade must NOT upgrade again.
    const cancel = { id: "evt_cancel1", type: "customer.subscription.deleted", data: { object: { customer: "cus_Test123", metadata: { org_id: orgA } } } };
    expect(await (await postWebhook(cancel)).json()).toMatchObject({ duplicate: false, plan: "free" });
    expect(await (await postWebhook(checkoutCompleted("evt_replay1", orgA, "pro"))).json()).toMatchObject({ duplicate: true, plan: "free" });
    expect((await billingFor(env, { orgId: orgA }).getSnapshot()).plan).toBe("free");
    // Company B was never touched.
    expect((await billingFor(env, { orgId: orgB }).getSnapshot()).plan).toBe("free");
  });

  it("an old event that arrives late changes nothing (out of order)", async () => {
    const user = await signUp("Late");
    const org = await companyOf(user.userId);
    const t = Math.floor(Date.now() / 1000);
    const cancel = { id: "evt_late_cancel", type: "customer.subscription.deleted", created: t, data: { object: { metadata: { org_id: org } } } };
    const oldPaid = { ...checkoutCompleted("evt_late_paid", org, "team"), created: t - 60 };
    expect(await (await postWebhook(cancel)).json()).toMatchObject({ plan: "free" });
    expect(await (await postWebhook(oldPaid)).json()).toMatchObject({ duplicate: true, plan: "free" });
    expect((await billingFor(env, { orgId: org }).getSnapshot()).plan).toBe("free");
  });

  it("an event for a company that doesn't exist, or without our metadata, is ignored", async () => {
    const ghost = await postWebhook(checkoutCompleted("evt_ghost1", "no-such-company"));
    expect(await ghost.json()).toMatchObject({ ignored: true });
    expect((await billingFor(env, { orgId: "no-such-company" }).getSnapshot()).plan).toBe("free");
    const unpaid = StripeEvent.parse({ ...checkoutCompleted("evt_unpaid1", orgA), data: { object: { payment_status: "unpaid", metadata: { org_id: orgA, plan: "team" } } } });
    expect(planChangeFromEvent(unpaid)).toBeNull();
    expect(planChangeFromEvent(StripeEvent.parse({ id: "evt_nometa1", type: "checkout.session.completed", data: { object: {} } }))).toBeNull();
  });

  it("accepts a correct signature among several, and only within 5 minutes", async () => {
    const body = '{"id":"evt_x"}';
    const now = Date.now();
    const t = Math.floor(now / 1000);
    const good = await stripeSignature(body, SECRET, t);
    expect(await verifyWebhook(body, `t=${t},v1=${"0".repeat(64)},v1=${good}`, SECRET, now)).toBe(true);
    expect(await verifyWebhook(body + " ", `t=${t},v1=${good}`, SECRET, now)).toBe(false);
    expect(await verifyWebhook(body, `t=${t},v1=${good}`, SECRET, now + 301_000)).toBe(false);
  });
});

describe.skipIf(!hasTestDb)("step 20 a cancellation stops queued work (with the test database)", () => {
  afterEach(() => vi.restoreAllMocks());

  /** A new company on Pro that has used 5,000 calls this month: over Free's 1,000, well under Pro's 20,000. */
  async function proCompany(name: string) {
    const user = await signUp(name);
    const org = await companyOf(user.userId);
    await insertFixture(org);
    await runInDurableObject(billingFor(env, { orgId: org }), (_o: CompanyBilling, state) =>
      state.storage.put("billing", { plan: "pro", status: "active", stripeCustomerId: "cus_Test123", month: monthOf(Date.now()), used: 5000 }),
    );
    return { user, org, token: await connect(user, clientId) };
  }
  async function ownerRow(org: string, sql: string, id: string) {
    const db = await connectAs("owner");
    try {
      await db.query("begin");
      await db.query("select set_config('app.tenant_id', $1, true)", [org]);
      const { rows } = await db.query(sql, [org, id]);
      await db.query("rollback");
      return rows[0];
    } finally {
      await db.end();
    }
  }
  const cancel = (id: string, org: string) => ({ id, type: "customer.subscription.deleted", created: Math.floor(Date.now() / 1000), data: { object: { customer: "cus_Test123", metadata: { org_id: org } } } });

  it("queued import batches are refused after the subscription is cancelled", async () => {
    const { org, token } = await proCompany("CancelImport");
    const sent: ImportMessage[] = [];
    vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (messages) => {
      for (const m of messages) sent.push(m.body as ImportMessage);
      return undefined as never;
    });
    const rows = Array.from({ length: 60 }, (_, i) => `2026-04-${String((i % 28) + 1).padStart(2, "0")},Ali Store,Lahore,Tape,1`);
    const res = await callTool("bulk_import_orders", { csv: ["order_date,customer,city,product,quantity", ...rows].join("\n") }, bearer(token));
    expect(res.body.result.isError).toBeFalsy();
    expect(sent).toHaveLength(2);
    expect(await processImportMessage(env, sent[0])).toBe("written"); // still on Pro

    expect(await (await postWebhook(cancel("evt_cancel_import", org))).json()).toMatchObject({ plan: "free" });
    expect(await processImportMessage(env, sent[1])).toBe("refused");

    // (Read the row directly: over Free's limit, get_import_status itself is refused now.)
    const row = await ownerRow(org, "select status, refused_reason from imports where org_id = $1 and import_id = $2", res.body.result.structuredContent.import_id);
    expect(row.status).toBe("refused");
    expect(row.refused_reason).toContain("plan changed to Free");
    // Checking is not counting: only the bulk_import_orders call itself was counted.
    expect((await billingFor(env, { orgId: org }).getSnapshot()).used).toBe(5001);
  });

  it("a queued report run is refused after the subscription is cancelled", async () => {
    const { org, token } = await proCompany("CancelReport");
    let params: ReportParams | undefined;
    vi.spyOn(env.SALES_REPORT, "create").mockImplementation(async (opts) => {
      params = opts?.params as ReportParams;
      return undefined as never;
    });
    const res = await callTool("start_sales_report", { year: 2026 }, bearer(token));
    expect(res.body.result.isError).toBeFalsy();
    expect(params).toBeDefined();

    await postWebhook(cancel("evt_cancel_report", org));
    expect(await checkRun(env, params!)).toBe("refused");
    const row = await ownerRow(org, "select status, refused_reason from sales_reports where org_id = $1 and run_id = $2", res.body.result.structuredContent.run_id);
    expect(row.status).toBe("refused");
    expect(row.refused_reason).toContain("plan changed to Free");
  });
});

describe("step 20 upgrade_plan (no database needed)", () => {
  it("a member can't upgrade (403); an admin is told billing is not configured", async () => {
    const member = await signUp("Clerk");
    await addMember(orgA, member.userId, "member");
    await setActiveCompany(member, orgA);
    const memberToken = await connect(member, clientId);
    const res = await callTool("upgrade_plan", { plan: "pro" }, bearer(memberToken));
    expect(res.body.result.isError).toBe(true);
    expect(text(res.body)).toContain("403 Forbidden");
    // The test Worker has no Stripe API key, so an admin gets a clear "not configured".
    const admin = await callTool("upgrade_plan", { plan: "pro" }, bearer(tokenA));
    expect(text(admin.body)).toContain("not configured");
  });

  it("the Checkout link carries only the caller's company, from the token", async () => {
    // No tool input can name a company: upgrade_plan takes a plan and the confirmation fields.
    const { body } = await mcp("tools/list", {}, bearer(tokenA));
    const tool = body.result.tools.find((t: { name: string }) => t.name === "upgrade_plan");
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(["confirmWord", "confirmationToken", "plan"]);

    // What is sent to Stripe: the company and user from the tenant context, in every place Stripe echoes back.
    let sent: URLSearchParams | undefined;
    const fetcher = (async (_url: string, init: RequestInit) => {
      sent = new URLSearchParams(String(init.body));
      return Response.json({ url: "https://checkout.stripe.com/c/pay/cs_test_1" });
    }) as unknown as typeof fetch;
    const url = await createCheckoutLink({ secretKey: "sk_test_x", priceId: "price_pro", plan: "pro", tenant: { orgId: orgA, userId: ali.userId }, origin: TEST_ORIGIN, fetcher });
    expect(url).toBe("https://checkout.stripe.com/c/pay/cs_test_1");
    expect(sent?.get("client_reference_id")).toBe(orgA);
    expect(sent?.get("metadata[org_id]")).toBe(orgA);
    expect(sent?.get("subscription_data[metadata][org_id]")).toBe(orgA);
    expect(sent?.get("metadata[started_by]")).toBe(ali.userId);
    expect([...(sent?.values() ?? [])]).not.toContain(orgB);
    expect(checkoutForm({ priceId: "price_pro", plan: "pro", tenant: { orgId: orgB, userId: bea.userId }, origin: TEST_ORIGIN }).get("metadata[org_id]")).toBe(orgB);

    // A link that is not Stripe Checkout is never handed to the user.
    const evil = (async () => Response.json({ url: "https://evil.example/pay" })) as unknown as typeof fetch;
    await expect(createCheckoutLink({ secretKey: "sk_test_x", priceId: "p", plan: "pro", tenant: { orgId: orgA, userId: ali.userId }, origin: TEST_ORIGIN, fetcher: evil })).rejects.toBeInstanceOf(StripeError);
  });
});
