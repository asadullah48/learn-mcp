import { env } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { callTool, mcp } from "./mcp-client";
import { addMember, companyOf, connectAs, hasTestDb, insertFixture } from "./helpers";
import { bearer, connect, registerClient, setActiveCompany, signUp, type TestUser } from "./oauth-helper";
import { backgroundTenant } from "../src/background";
import { forTenant } from "../src/db";
import { isEventMessage, processEventMessage, type EventMessage } from "../src/event-delivery";
import { createOrder } from "../src/sales";
import { checkWebhookUrl, isPrivateAddress, signWebhook, webhookSecretBytes } from "../src/webhook";

// Step 15: the Events extension. Webhook receivers and DNS are faked by
// replacing fetch, and the tests catch what create_order sends to the EVENTS
// queue, then run the consumer on those exact messages (as step 12 does).
const text = (body: any) => body.result?.content?.[0]?.text ?? JSON.stringify(body);
const SECRET = "whsec_" + btoa("0123456789abcdef0123456789abcdef"); // 32 bytes
const PUBLIC_IP = "93.184.215.14";

afterEach(() => vi.restoreAllMocks());

/** Our own HMAC check, written separately from src/webhook.ts. */
async function signatureOk(secret: string, headers: Headers, body: string): Promise<boolean> {
  const key = Uint8Array.from(atob(secret.slice(6)), (c) => c.charCodeAt(0));
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const [, sig] = headers.get("webhook-signature")!.split(",");
  const signed = `${headers.get("webhook-id")}.${headers.get("webhook-timestamp")}.${body}`;
  return crypto.subtle.verify("HMAC", k, Uint8Array.from(atob(sig), (c) => c.charCodeAt(0)), new TextEncoder().encode(signed));
}

interface Received {
  url: string;
  headers: Headers;
  body: any;
  raw: string;
}

/**
 * Replaces fetch for the Worker: DNS over HTTPS answers from `dns`, and
 * webhook POSTs are recorded and answered by `answer` (default: echo a
 * verification challenge, 200 for everything else).
 */
function fakeInternet(opts: { dns?: Record<string, string>; answer?: (r: Received) => Response } = {}) {
  const received: Received[] = [];
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
    if (url.hostname === "cloudflare-dns.com") {
      const name = url.searchParams.get("name")!;
      const ip = opts.dns?.[name] ?? PUBLIC_IP;
      const answer = url.searchParams.get("type") === "A" ? [{ type: 1, data: ip }] : [];
      return Response.json({ Answer: answer });
    }
    if (url.hostname.endsWith(".example.com")) {
      const raw = String(init?.body ?? "");
      const r = { url: url.toString(), headers: new Headers(init?.headers), body: JSON.parse(raw), raw };
      expect(init?.redirect).toBe("manual"); // redirects are never followed
      received.push(r);
      if (opts.answer) return opts.answer(r);
      if (r.body.type === "verification") return new Response(r.body.challenge);
      return new Response("ok");
    }
    return realFetch(input, init);
  });
  return received;
}

describe("step 15 Events (no database needed)", () => {
  let token = "";
  beforeAll(async () => {
    token = await connect(await signUp("EventProbe"), await registerClient());
  });

  it("advertises the Events extension next to Tasks in server/discover", async () => {
    const { body } = await mcp("server/discover", {}, bearer(token));
    expect(body.result.capabilities.extensions).toHaveProperty("io.modelcontextprotocol/events");
    expect(body.result.capabilities.extensions).toHaveProperty("io.modelcontextprotocol/tasks");
  });

  it("events/list describes both events with poll and webhook delivery (no push) and small payload schemas", async () => {
    const { body } = await mcp("events/list", {}, bearer(token));
    const events = body.result.events;
    expect(events.map((e: any) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
    for (const e of events) {
      expect(e.delivery).toEqual(["poll", "webhook"]);
      expect(e.inputSchema).toEqual({ type: "object", properties: {}, additionalProperties: false });
    }
    expect(Object.keys(events[0].payloadSchema.properties).sort()).toEqual(["customer_name", "line_count", "order_date", "order_ref", "total"]);
    expect(Object.keys(events[1].payloadSchema.properties).sort()).toEqual(["month", "threshold", "total"]);
  });

  it("answers events/stream (push) with method not found, as the spec asks of a server that does not offer it", async () => {
    const { body } = await mcp("events/stream", { name: "order.created", arguments: {}, cursor: null }, bearer(token));
    expect(body.error.code).toBe(-32601);
  });

  it("lists list_recent_events as a read-only fallback with no company or user input", async () => {
    const { body } = await mcp("tools/list", {}, bearer(token));
    const tool = body.result.tools.find((t: { name: string }) => t.name === "list_recent_events");
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(["limit", "name"]);
    expect(tool.annotations.readOnlyHint).toBe(true);
  });

  it("refuses unsafe webhook URLs: http, local names, private and metadata addresses, tricks with numbers", async () => {
    const neverCalled = async () => {
      throw new Error("DNS must not be asked");
    };
    for (const bad of [
      "http://hooks.example.com/x",
      "https://localhost/x",
      "https://api.internal/x",
      "https://printer.local/x",
      "https://intranet/x",
      "https://10.0.0.5/x",
      "https://169.254.169.254/latest/meta-data",
      "https://2130706433/x", // 127.0.0.1 written as one number
      "https://0x7f.1/x", // 127.0.0.1 in hex
      "https://[::1]/x",
      "https://[::ffff:127.0.0.1]/x",
      "https://[fd00::1]/x",
      "https://user:pw@hooks.example.com/x",
      "https://hooks.example.com:8443/x",
    ]) {
      await expect(checkWebhookUrl(bad, neverCalled), bad).rejects.toThrow(/https|private|local|internal|user name|port/);
    }
    // A public-looking name whose DNS points inside a network is refused too.
    await expect(checkWebhookUrl("https://sneaky.example.com/x", async () => ["10.1.2.3"])).rejects.toThrow(/private or local/);
    await expect(checkWebhookUrl("https://broken.example.com/x", async () => { throw new Error("down"); })).rejects.toThrow(/could not be looked up/);
    await expect(checkWebhookUrl("https://hooks.example.com/in#frag", async () => [PUBLIC_IP])).resolves.toBe("https://hooks.example.com/in");
    expect(isPrivateAddress("8.8.8.8")).toBe(false);
    expect(isPrivateAddress("100.64.0.1")).toBe(true);
    expect(isPrivateAddress("2606:4700::1111")).toBe(false);
  });

  it("accepts only whsec_ secrets of 24 to 64 bytes, and signs like Standard Webhooks", async () => {
    expect(webhookSecretBytes(SECRET)).not.toBeNull();
    expect(webhookSecretBytes("whsec_" + btoa("too short"))).toBeNull();
    expect(webhookSecretBytes("secret-without-prefix")).toBeNull();
    // Inputs in the style of the Standard Webhooks examples. The expected value
    // was computed separately with Python's hmac module (HMAC-SHA256 over
    // "id.timestamp.body" with the base64-decoded secret), not by this code.
    const sig = await signWebhook("whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", "msg_p5jXN8AQM9LWM0D4loKWxJek", 1614265330, '{"test": 2432232314}');
    expect(sig).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  });

  it("events/subscribe refuses a bad secret or an unsafe URL before calling out", async () => {
    const received = fakeInternet();
    const badSecret = await mcp("events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url: "https://hooks.example.com/a", secret: "abc" }, cursor: null }, bearer(token));
    expect(badSecret.body.error.message).toMatch(/whsec_/);
    const badUrl = await mcp("events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url: "https://10.0.0.1/a", secret: SECRET }, cursor: null }, bearer(token));
    expect(badUrl.body.error.message).toMatch(/private or local/);
    const unknown = await mcp("events/subscribe", { name: "orders.deleted", arguments: {}, delivery: { mode: "webhook", url: "https://hooks.example.com/a", secret: SECRET }, cursor: null }, bearer(token));
    expect(unknown.body.error.message).toMatch(/Unknown event/);
    expect(received).toHaveLength(0);
  });

  it("drops queue messages with a bad shape or a forged envelope", () => {
    const ok = { envelope: { orgId: "org1", userId: "u1", requestId: "r" }, eventId: crypto.randomUUID() };
    expect(isEventMessage(ok)).toBe(true);
    expect(isEventMessage({ ...ok, eventId: "1; drop table" })).toBe(false);
    expect(isEventMessage({ ...ok, envelope: { ...ok.envelope, orgId: "org:1" } })).toBe(false);
  });
});

describe.skipIf(!hasTestDb)("step 15 Events with the outbox, queue and webhooks (with the test database)", () => {
  let clientId = "";
  let ali: TestUser, bea: TestUser;
  let orgA = "", orgB = "";
  let tokenA = "", tokenB = "";
  const subscribe = (token: string, url: string, name = "order.created") =>
    mcp("events/subscribe", { name, arguments: {}, delivery: { mode: "webhook", url, secret: SECRET }, cursor: null, maxAgeMs: 0 }, bearer(token));
  const poll = (token: string, cursor: string | null, extra: Record<string, unknown> = {}) =>
    mcp("events/poll", { name: "order.created", arguments: {}, cursor, ...extra }, bearer(token));

  /** create_order, returning the result and the event messages it queued. */
  async function order(token: string, args: Record<string, unknown>) {
    const sent: EventMessage[] = [];
    const spy = vi.spyOn(env.EVENTS, "sendBatch").mockImplementation(async (messages) => {
      for (const m of messages) sent.push(m.body as EventMessage);
      return undefined as never;
    });
    const res = await callTool("create_order", args, bearer(token));
    spy.mockRestore();
    expect(res.body.result.isError, text(res.body)).toBeFalsy();
    return { order: res.body.result.structuredContent, sent };
  }

  async function outbox(orgId: string): Promise<Array<{ name: string; data: any; published: boolean }>> {
    const db = await connectAs("owner");
    try {
      await db.query("begin");
      await db.query("select set_config('app.tenant_id', $1, true)", [orgId]);
      const { rows } = await db.query("select name, data, published_at is not null as published from event_outbox where org_id = $1 order by seq", [orgId]);
      await db.query("rollback");
      return rows;
    } finally {
      await db.end();
    }
  }

  beforeAll(async () => {
    clientId = await registerClient();
    ali = await signUp("EventAli");
    bea = await signUp("EventBea");
    orgA = await companyOf(ali.userId);
    orgB = await companyOf(bea.userId);
    await insertFixture(orgA);
    await insertFixture(orgB);
    tokenA = await connect(ali, clientId);
    tokenB = await connect(bea, clientId);
  });

  it("create_order writes order.created to the outbox and queues it with the tenant envelope", async () => {
    const { order: o, sent } = await order(tokenA, { customer: "Ali Store", order_date: "2026-06-01", items: [{ product: "Tape", quantity: 2 }] });
    const rows = await outbox(orgA);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: "order.created", published: false });
    expect(rows[0].data).toEqual({ order_ref: o.order_ref, order_date: "2026-06-01", customer_name: "Ali Store", total: 400, line_count: 1 });
    expect(JSON.stringify(rows[0].data)).not.toMatch(/@/); // no email
    expect(sent).toHaveLength(1);
    expect(sent[0].envelope).toMatchObject({ orgId: orgA, userId: ali.userId });
  });

  it("a rolled-back order leaves no event behind (same transaction)", async () => {
    const before = (await outbox(orgA)).length;
    const tenant = backgroundTenant(env, { orgId: orgA, userId: ali.userId, requestId: "rollback-test" }, "admin");
    await expect(
      forTenant(env, tenant, async (db) => {
        await createOrder(db, orgA, { customerName: "Ali Store", items: [{ product: "Tape", quantity: 1 }] });
        throw new Error("something failed after the order was written");
      }),
    ).rejects.toThrow(/something failed/);
    expect(await outbox(orgA)).toHaveLength(before);
  });

  it("sales.threshold_reached fires once when a month reaches the playbook target, not again", async () => {
    const set = await callTool("update_company_playbook", { monthly_revenue_target: 20000 }, bearer(tokenA));
    expect(set.body.result.isError).toBeFalsy();
    // January already has 18,800 in the fixture: 10 x Tape (2,000) crosses 20,000.
    await order(tokenA, { customer: "Bilal Mart", order_date: "2026-01-25", items: [{ product: "Tape", quantity: 10 }] });
    await order(tokenA, { customer: "Bilal Mart", order_date: "2026-01-26", items: [{ product: "Tape", quantity: 1 }] });
    const thresholds = (await outbox(orgA)).filter((r) => r.name === "sales.threshold_reached");
    expect(thresholds.map((t) => t.data)).toEqual([{ month: "2026-01", total: 20800, threshold: 20000 }]);
    // Company B has the same sales but no target: nothing for B.
    expect(await outbox(orgB)).toEqual([]);
  });

  it("events/poll starts at the head, returns new events after the cursor, and never shows another company's", async () => {
    const start = (await poll(tokenA, null)).body.result;
    expect(start).toMatchObject({ events: [], truncated: false, hasMore: false, nextPollMs: 5000 });
    const { order: o } = await order(tokenA, { customer: "Ali Store", order_date: "2026-06-02", items: [{ product: "Cold Box", quantity: 1 }] });
    const next = (await poll(tokenA, start.cursor)).body.result;
    expect(next.events.map((e: any) => e.data.order_ref)).toEqual([o.order_ref]);
    expect(next.events[0]).toMatchObject({ name: "order.created", eventId: expect.stringMatching(/^[0-9a-f-]{36}$/), timestamp: expect.stringMatching(/Z$/) });
    expect((await poll(tokenA, next.cursor)).body.result.events).toEqual([]);
    // maxAgeMs replays recent history from a null cursor.
    const replay = (await poll(tokenA, null, { maxAgeMs: 60_000 })).body.result;
    expect(replay.events.length).toBeGreaterThanOrEqual(4);
    // Tenant isolation: B, even from cursor 0 with a long replay, sees none of A's events.
    expect((await poll(tokenB, "0")).body.result.events).toEqual([]);
    expect((await poll(tokenB, null, { maxAgeMs: 60_000 })).body.result.events).toEqual([]);
    expect((await poll(tokenA, "not-a-cursor")).body.error.message).toMatch(/cursor is not valid/);
  });

  it("list_recent_events (the fallback) shows A's events to A and nothing to B", async () => {
    const a = await callTool("list_recent_events", { limit: 50 }, bearer(tokenA));
    const names = a.body.result.structuredContent.events.map((e: any) => e.name);
    expect(names).toContain("order.created");
    expect(names).toContain("sales.threshold_reached");
    expect(text(a.body)).toMatch(/sales.threshold_reached: 2026-01 reached 20800 \(target 20000\)/);
    const b = await callTool("list_recent_events", {}, bearer(tokenB));
    expect(b.body.result.structuredContent.events).toEqual([]);
  });

  it("subscribes a webhook only after the receiver echoes a signed challenge", async () => {
    const received = fakeInternet();
    const res = await subscribe(tokenA, "https://hooks-a.example.com/stockroom");
    expect(res.body.result).toMatchObject({ id: expect.stringMatching(/^sub_/), truncated: false });
    expect(Date.parse(res.body.result.refreshBefore)).toBeGreaterThan(Date.now());
    expect(received).toHaveLength(1);
    expect(received[0].body.type).toBe("verification");
    expect(await signatureOk(SECRET, received[0].headers, received[0].raw)).toBe(true);
    expect(received[0].headers.get("X-MCP-Subscription-Id")).toBe(res.body.result.id);

    // A receiver that does not echo the challenge is refused and not stored.
    vi.restoreAllMocks();
    fakeInternet({ answer: () => new Response("hello") });
    const refused = await subscribe(tokenA, "https://not-mine.example.com/x");
    expect(refused.body.error.message).toMatch(/did not pass verification/);

    // B subscribes its own receiver.
    vi.restoreAllMocks();
    fakeInternet();
    expect((await subscribe(tokenB, "https://hooks-b.example.com/stockroom")).body.result.id).toMatch(/^sub_/);
  });

  it("delivers A's event, signed, only to A's subscriber; a forged envelope and a second copy are ignored", async () => {
    const { sent } = await order(tokenA, { customer: "Ali Store", order_date: "2026-06-03", items: [{ product: "Tape", quantity: 3 }] });
    const received = fakeInternet();

    // Forged: company B's envelope with company A's event id finds nothing.
    const forged = { ...sent[0], envelope: { orgId: orgB, userId: bea.userId, requestId: "forged" } };
    expect(await processEventMessage(env, forged)).toBe("invalid");
    expect(received).toHaveLength(0);

    expect(await processEventMessage(env, sent[0])).toBe("delivered");
    expect(received.map((r) => new URL(r.url).hostname)).toEqual(["hooks-a.example.com"]);
    expect(received[0].body).toMatchObject({ eventId: sent[0].eventId, name: "order.created", data: { total: 600, customer_name: "Ali Store" } });
    expect(await signatureOk(SECRET, received[0].headers, received[0].raw)).toBe(true);

    // The queue delivers at least once: the same message again sends nothing.
    expect(await processEventMessage(env, sent[0])).toBe("duplicate");
    expect(received).toHaveLength(1);
    expect((await outbox(orgA)).at(-1)!.published).toBe(true);
  });

  it("retries a failed delivery without sending twice to a subscriber that already has it", async () => {
    const { sent } = await order(tokenA, { customer: "Ali Store", order_date: "2026-06-04", items: [{ product: "Tape", quantity: 1 }] });
    let fail = true;
    const received = fakeInternet({ answer: () => (fail ? new Response("busy", { status: 503 }) : new Response("ok")) });
    await expect(processEventMessage(env, sent[0])).rejects.toThrow(/retrying/);
    fail = false;
    expect(await processEventMessage(env, sent[0])).toBe("delivered");
    expect(await processEventMessage(env, sent[0])).toBe("duplicate");
    expect(received.map((r) => r.body.eventId)).toEqual([sent[0].eventId, sent[0].eventId]); // one failure, one success
    // The same webhook-id both times, so the receiver can dedupe too.
    expect(received[0].headers.get("webhook-id")).toBe(received[1].headers.get("webhook-id"));
  });

  it("a subscriber removed from the company gets no more events, only a 'terminated' notice", async () => {
    const carl = await signUp("EventCarl");
    await addMember(orgA, carl.userId, "member");
    await setActiveCompany(carl, orgA);
    const tokenCarl = await connect(carl, clientId);
    fakeInternet();
    expect((await subscribe(tokenCarl, "https://hooks-carl.example.com/x")).body.result.id).toMatch(/^sub_/);
    vi.restoreAllMocks();

    // Carl is removed while an event waits in the queue.
    const { sent } = await order(tokenA, { customer: "Ali Store", order_date: "2026-06-05", items: [{ product: "Tape", quantity: 1 }] });
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?`).bind(carl.userId, orgA).run();

    const received = fakeInternet();
    expect(await processEventMessage(env, sent[0])).toBe("delivered");
    const toCarl = received.filter((r) => r.url.includes("hooks-carl"));
    expect(toCarl.map((r) => r.body.type)).toEqual(["terminated"]);
    expect(JSON.stringify(toCarl[0].body)).not.toContain(sent[0].eventId);
    expect(received.filter((r) => r.url.includes("hooks-a")).map((r) => r.body.eventId)).toEqual([sent[0].eventId]);

    // And his subscription is gone: the next event does not even try him.
    const { sent: later } = await order(tokenA, { customer: "Ali Store", order_date: "2026-06-06", items: [{ product: "Tape", quantity: 1 }] });
    received.length = 0;
    await processEventMessage(env, later[0]);
    expect(received.filter((r) => r.url.includes("hooks-carl"))).toEqual([]);
  });

  it("re-checks DNS at delivery: a receiver whose name now points inside a network is dropped", async () => {
    fakeInternet();
    expect((await subscribe(tokenA, "https://rebind.example.com/x")).body.result.id).toMatch(/^sub_/);
    vi.restoreAllMocks();
    const { sent } = await order(tokenA, { customer: "Ali Store", order_date: "2026-06-07", items: [{ product: "Tape", quantity: 1 }] });
    const received = fakeInternet({ dns: { "rebind.example.com": "10.0.0.7" } });
    expect(await processEventMessage(env, sent[0])).toBe("delivered");
    expect(received.filter((r) => r.url.includes("rebind"))).toEqual([]);
  });

  it("events/unsubscribe removes only the caller's own subscription", async () => {
    // B tries to remove A's subscription by naming A's URL: nothing happens to A's.
    await mcp("events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url: "https://hooks-a.example.com/stockroom" } }, bearer(tokenB));
    const { sent } = await order(tokenA, { customer: "Ali Store", order_date: "2026-06-08", items: [{ product: "Tape", quantity: 1 }] });
    let received = fakeInternet();
    await processEventMessage(env, sent[0]);
    expect(received.filter((r) => r.url.includes("hooks-a"))).toHaveLength(1);
    vi.restoreAllMocks();

    // A removes its own: the next event is not sent to it.
    await mcp("events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url: "https://hooks-a.example.com/stockroom" } }, bearer(tokenA));
    const { sent: later } = await order(tokenA, { customer: "Ali Store", order_date: "2026-06-09", items: [{ product: "Tape", quantity: 1 }] });
    received = fakeInternet();
    await processEventMessage(env, later[0]);
    expect(received).toEqual([]);
  });

  it("row-level security is forced on event_outbox, and the connector acting as B sees none of A's events", async () => {
    const owner = await connectAs("owner");
    try {
      const { rows } = await owner.query(`select relrowsecurity, relforcerowsecurity from pg_class where relname = 'event_outbox'`);
      expect(rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    } finally {
      await owner.end();
    }
    const app = await connectAs("app");
    try {
      await app.query("begin");
      await app.query("select set_config('app.tenant_id', $1, true)", [orgB]);
      const { rows } = await app.query("select count(*)::int as n from event_outbox where org_id = $1", [orgA]);
      expect(rows[0].n).toBe(0);
      await app.query("rollback");
    } finally {
      await app.end();
    }
  });
});
