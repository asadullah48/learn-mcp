import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { callTool, mcp } from "../mcp-client";
import { companyOf, connectAs, hasTestDb, insertFixture, type TestRole } from "../helpers";
import { bearer, call, connect, json, registerClient, setActiveCompany, signUp, type TestUser } from "../oauth-helper";
import { encodeCursor } from "../../src/sales";

/**
 * The step 7 cross-tenant suite. Two companies:
 *   A  (Ali's company)  shared tier: shared database, row-level security
 *   B  (Bea's company)  dedicated tier: its OWN database (HYPERDRIVE_ENTERPRISE)
 * Acting as one company, every test tries to reach the other. Every attempt
 * must fail. Markers that exist in only one place prove where data came from.
 */

const A_MARKER = "Only-A Shared Traders";
const B_MARKER = "Only-B Enterprise Buyer"; // exists ONLY in the dedicated database

let ali: TestUser;
let bea: TestUser;
let orgA = "";
let orgB = "";
let clientId = "";
let tokenA = "";
let tokenB = "";

async function asTenant(role: TestRole, orgId: string, fn: (q: (sql: string, params?: unknown[]) => Promise<any>) => Promise<void>) {
  const db = await connectAs(role);
  try {
    await db.query("begin");
    await db.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    await fn((sql, params = []) => db.query(sql, params));
    await db.query("commit");
  } finally {
    await db.end();
  }
}

/** Adds a customer and one order for them (2 x Cold Box) in the given database. */
async function addMarkerOrder(role: TestRole, orgId: string, customer: string, ref: string) {
  await asTenant(role, orgId, async (q) => {
    await q(`insert into customers (org_id, name, email, city) values ($1, $2, $3, 'Gwadar')`, [orgId, customer, `${ref.toLowerCase()}@x.example`]);
    await q(
      `insert into orders (org_id, order_ref, customer_id, order_date)
       select $1, $2, customer_id, '2026-03-01' from customers where org_id = $1 and name = $3`,
      [orgId, ref, customer],
    );
    await q(
      `insert into order_items (org_id, order_id, product_id, quantity, unit_price)
       select $1, o.order_id, p.product_id, 2, 9000 from orders o join products p on p.org_id = $1 and p.name = 'Cold Box'
        where o.org_id = $1 and o.order_ref = $2`,
      [orgId, ref],
    );
  });
}

const textOf = (body: any) => JSON.stringify(body.result ?? body.error ?? body);

describe.skipIf(!hasTestDb)("step 08 cross-tenant suite (shared + dedicated)", () => {
  beforeAll(async () => {
    clientId = await registerClient();
    ali = await signUp("Ali");
    bea = await signUp("Bea");
    orgA = await companyOf(ali.userId);
    orgB = await companyOf(bea.userId);

    // A: shared tier (no tenants row needed). Data in the SHARED database.
    await insertFixture(orgA, "shared");
    await addMarkerOrder("owner", orgA, A_MARKER, "SO-A-ONLY");

    // B: dedicated tier. The router learns it from the tenants table in the
    // shared database; B's data goes ONLY into the dedicated database.
    await asTenant("owner", orgB, (q) =>
      q(`insert into tenants (org_id, tier, database_binding) values ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE')`, [orgB]),
    );
    await insertFixture(orgB, "dedicated");
    await addMarkerOrder("dedicated-owner", orgB, B_MARKER, "SO-B-ONLY");

    tokenA = await connect(ali, clientId);
    tokenB = await connect(bea, clientId);
  });

  it("each company's queries reach its own database (B's rows exist only in the dedicated one)", async () => {
    const b = await callTool("list_orders", { limit: 50 }, bearer(tokenB));
    expect(b.body.result.isError).toBeFalsy();
    expect(textOf(b.body)).toContain("SO-B-ONLY");
    expect(textOf(b.body)).not.toContain("SO-A-ONLY");

    const a = await callTool("list_orders", { limit: 50 }, bearer(tokenA));
    expect(textOf(a.body)).toContain("SO-A-ONLY");
    expect(textOf(a.body)).not.toContain("SO-B-ONLY");

    // And the shared database really has none of B's rows.
    const db = await connectAs("owner");
    try {
      await db.query("begin");
      await db.query("select set_config('app.tenant_id', $1, true)", [orgB]);
      // The owner here may bypass row-level security, so filter by company explicitly.
      const { rows } = await db.query("select count(*)::int as n from orders where org_id = $1", [orgB]);
      expect(rows[0].n).toBe(0);
      await db.query("rollback");
    } finally {
      await db.end();
    }
  });

  const readTools: [string, Record<string, unknown>][] = [
    ["list_orders", { limit: 50 }],
    ["get_sales_summary", { group_by: "customer" }],
    ["answer_business_question", { question: "top_customers", limit: 20 }],
    ["get_company_settings", {}],
    ["list_my_companies", {}],
    ["list_company_members", {}],
    // Step 9: the order form widget's choices (customers and products).
    ["open_order_form", {}],
    // Step 20: the plan and usage come from the caller's own CompanyBilling object.
    ["get_my_plan", {}],
  ];

  it.each(readTools)("A can't see B through %s, and B can't see A", async (tool, args) => {
    const a = await callTool(tool, args, bearer(tokenA));
    expect(textOf(a.body)).not.toContain(B_MARKER);
    expect(textOf(a.body)).not.toContain(orgB);
    expect(textOf(a.body)).not.toContain(bea.email);
    const b = await callTool(tool, args, bearer(tokenB));
    expect(textOf(b.body)).not.toContain(A_MARKER);
    expect(textOf(b.body)).not.toContain(orgA);
    expect(textOf(b.body)).not.toContain(ali.email);
  });

  it("the order form (step 9) offers each company only its own customers", async () => {
    const a = await callTool("open_order_form", {}, bearer(tokenA));
    expect(a.body.result.isError).toBeFalsy();
    const aNames = a.body.result.structuredContent.customers.map((c: { name: string }) => c.name);
    expect(aNames).toContain(A_MARKER);
    expect(aNames).not.toContain(B_MARKER);
    const b = await callTool("open_order_form", {}, bearer(tokenB));
    const bNames = b.body.result.structuredContent.customers.map((c: { name: string }) => c.name);
    expect(bNames).toContain(B_MARKER);
    expect(bNames).not.toContain(A_MARKER);
  });

  it("a guessed order (a forged cursor, or B's customer name) returns nothing of B", async () => {
    const forged = encodeCursor({ order_date: "2026-03-02", order_id: 999999 });
    const byCursor = await callTool("list_orders", { limit: 50, cursor: forged }, bearer(tokenA));
    expect(textOf(byCursor.body)).not.toContain("SO-B-ONLY");
    const byName = await callTool("list_orders", { limit: 50, customer: B_MARKER }, bearer(tokenA));
    expect(textOf(byName.body)).not.toContain("SO-B-ONLY");
    const order = await callTool("create_order", { customer: B_MARKER, items: [{ product: "Tape", quantity: 1 }] }, bearer(tokenA));
    expect(order.body.result.isError).toBe(true);
    expect(textOf(order.body)).toContain("No customer named");
  });

  it("a tool argument naming another company is ignored: A still gets only A", async () => {
    const res = await callTool("list_orders", { limit: 50, org_id: orgB, company: orgB, user_id: bea.userId }, bearer(tokenA));
    expect(textOf(res.body)).not.toContain("SO-B-ONLY");
  });

  it("no resource or prompt can leak another company (only the static step 9 widgets are listed)", async () => {
    const prompts = await mcp("prompts/list", {}, bearer(tokenA));
    expect(prompts.body.result?.prompts ?? []).toEqual([]);
    // Step 10: the only template is the Skills extension's skill://{+path}.
    // What it serves depends on the caller (see test/skills.test.ts).
    const templates = await mcp("resources/templates/list", {}, bearer(tokenA));
    expect(templates.body.result.resourceTemplates.map((t: { uriTemplate: string }) => t.uriTemplate)).toEqual(["skill://{+path}"]);
    // Step 9: the only resources are the three ui:// widgets. They are static
    // HTML, the same bytes for every company, with no company data inside.
    const listA = await mcp("resources/list", {}, bearer(tokenA));
    const listB = await mcp("resources/list", {}, bearer(tokenB));
    expect(listA.body.result.resources).toEqual(listB.body.result.resources);
    for (const r of listA.body.result.resources) {
      expect(r.uri).toMatch(/^ui:\/\/stockroom\//);
      const a = await mcp("resources/read", { uri: r.uri }, bearer(tokenA));
      const b = await mcp("resources/read", { uri: r.uri }, bearer(tokenB));
      expect(a.body.result.contents[0].text).toBe(b.body.result.contents[0].text);
      expect(textOf(a.body)).not.toContain(orgB);
      expect(textOf(a.body)).not.toContain(B_MARKER);
    }
    const read = await mcp("resources/read", { uri: `stockroom://org/${orgB}/orders` }, bearer(tokenA));
    expect(textOf(read.body)).not.toContain("SO-B-ONLY");
    expect(read.body.error ?? read.body.result?.isError).toBeTruthy();
  });

  it("KV: settings are cached per company, and A's cache can't serve B's entry", async () => {
    const set = await callTool("update_company_settings", { currency: "AED" }, bearer(tokenA));
    expect(set.body.result.isError).toBeFalsy();
    // Plant a value under B's key. A must never read it.
    await env.SETTINGS_KV.put(`org:${orgB}:settings`, JSON.stringify({ currency: "BBB", fiscal_year_start: 1, sales_threshold: 1 }));
    const a = await callTool("get_company_settings", {}, bearer(tokenA));
    expect(a.body.result.structuredContent.currency).toBe("AED");
    // B reads its own key, and its database (the dedicated one) never saw AED.
    await env.SETTINGS_KV.delete(`org:${orgB}:settings`);
    const b = await callTool("get_company_settings", {}, bearer(tokenB));
    expect(b.body.result.structuredContent.currency).toBe("PKR");
    const keys = (await env.SETTINGS_KV.list({ prefix: `org:${orgA}:` })).keys.map((k) => k.name);
    expect(keys).toEqual([`org:${orgA}:settings`]);
  });

  it("an update clears the cache, so the next read is fresh", async () => {
    await callTool("get_company_settings", {}, bearer(tokenA)); // fills the cache
    await callTool("update_company_settings", { fiscal_year_start: 1 }, bearer(tokenA));
    const a = await callTool("get_company_settings", {}, bearer(tokenA));
    expect(a.body.result.structuredContent.fiscal_year_start).toBe(1);
  });

  it("a query with its WHERE clause removed still returns only the current company (RLS), on both tiers", async () => {
    for (const [role, org, other] of [
      ["app", orgA, "SO-B-ONLY"],
      ["dedicated-app", orgB, "SO-A-ONLY"],
    ] as const) {
      const db = await connectAs(role);
      try {
        await db.query("begin");
        await db.query("select set_config('app.tenant_id', $1, true)", [org]);
        const { rows } = await db.query("select org_id, order_ref from orders");
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every((r: { org_id: string }) => r.org_id === org)).toBe(true);
        expect(rows.map((r: { order_ref: string }) => r.order_ref)).not.toContain(other);
        await db.query("rollback");
      } finally {
        await db.end();
      }
    }
  });

  it("A can't switch to company B: Better Auth refuses, fails closed, and A's tokens never speak for B", async () => {
    const res = await call("/api/auth/organization/set-active", json({ organizationId: orgB }, ali.cookie));
    expect(res.ok).toBe(false);
    await res.text();
    // The token A already holds is unchanged: still A, never B.
    const still = await callTool("list_orders", { limit: 50 }, bearer(tokenA));
    expect(textOf(still.body)).toContain("SO-A-ONLY");
    expect(textOf(still.body)).not.toContain("SO-B-ONLY");

    // Better Auth also clears A's active company after the refused switch
    // (fail closed). A token made now names no company, and the server refuses it.
    const noCompany = await connect(ali, clientId);
    const refused = await callTool("list_orders", { limit: 50 }, bearer(noCompany));
    expect(refused.status).toBe(401);
    expect(textOf(refused.body)).not.toContain("SO-B-ONLY");

    // Ali picks his own company again (as on the picker page) and is back in A only.
    await setActiveCompany(ali, orgA);
    const fresh = await connect(ali, clientId);
    const orders = await callTool("list_orders", { limit: 50 }, bearer(fresh));
    expect(textOf(orders.body)).toContain("SO-A-ONLY");
    expect(textOf(orders.body)).not.toContain("SO-B-ONLY");
  });

  it("only an admin may change settings, invite or remove; the invited email alone can accept", async () => {
    // Bea (admin of B) invites Carl. Dan, signed in with another email, can't take Carl's invitation.
    const carlEmail = `carl-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const invite = await callTool("invite_member", { email: carlEmail }, bearer(tokenB));
    expect(invite.body.result.isError).toBeFalsy();
    const { invitation_id, accept_url } = invite.body.result.structuredContent;
    expect(accept_url).toContain("/accept-invitation?id=");

    const dan = await signUp("Dan");
    const stolen = await call("/api/auth/organization/accept-invitation", json({ invitationId: invitation_id }, dan.cookie));
    expect(stolen.ok).toBe(false);
    await stolen.text();

    const carl = await signUp("Carl", carlEmail);
    const accepted = await call("/api/auth/organization/accept-invitation", json({ invitationId: invitation_id }, carl.cookie));
    expect(accepted.ok).toBe(true);
    await accepted.text();

    // Carl is now in two companies: his own and B. He picks B when connecting.
    await setActiveCompany(carl, orgB);
    const tokenCarl = await connect(carl, clientId);
    const seen = await callTool("list_orders", { limit: 50 }, bearer(tokenCarl));
    expect(textOf(seen.body)).toContain("SO-B-ONLY"); // B's dedicated data
    const companies = await callTool("list_my_companies", {}, bearer(tokenCarl));
    expect(companies.body.result.structuredContent.companies).toHaveLength(2);

    // A member (Carl) is refused the admin tools.
    for (const [tool, args] of [
      ["update_company_settings", { currency: "USD" }],
      ["invite_member", { email: "x@example.com" }],
      ["remove_member", { email: bea.email }],
    ] as const) {
      const res = await callTool(tool, args, bearer(tokenCarl));
      expect(res.body.result.isError, tool).toBe(true);
      expect(textOf(res.body), tool).toContain("403");
    }

    // Removal (step 16): the first call only asks for confirmation (nothing
    // changes), the second sends the sealed token and the typed email.
    const preview = await callTool("remove_member", { email: carlEmail }, bearer(tokenB));
    const asked = preview.body.result.structuredContent;
    expect(asked.removed).toBe(false);
    expect(asked.confirmationRequired).toBe(true);
    expect((await mcp("tools/list", {}, bearer(tokenCarl))).status).toBe(200);
    const removed = await callTool(
      "remove_member",
      { email: carlEmail, confirmationToken: asked.confirmationToken, confirmWord: carlEmail },
      bearer(tokenB),
    );
    expect(removed.body.result.structuredContent.removed).toBe(true);

    // Carl's very next request is refused, though his token has not expired.
    expect((await mcp("tools/list", {}, bearer(tokenCarl))).status).toBe(403);
  });

  it("an admin of A can't remove or see B's members by naming their email", async () => {
    const res = await callTool("remove_member", { email: bea.email }, bearer(tokenA));
    expect(res.body.result.isError).toBe(true);
    expect(textOf(res.body)).toContain("No member with the email");
    const still = await callTool("list_orders", { limit: 5 }, bearer(tokenB));
    expect(still.status).toBe(200);
  });

  it("an admin can't remove themselves", async () => {
    const res = await callTool("remove_member", { email: ali.email }, bearer(tokenA));
    expect(res.body.result.isError).toBe(true);
    expect(textOf(res.body)).toContain("can't remove yourself");
  });
});
