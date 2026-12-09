import { beforeAll, describe, expect, it } from "vitest";
import { callTool } from "./mcp-client";
import { companyOf, connectAs, hasTestDb, insertFixture } from "./helpers";
import { bearer, connect, registerClient, signUp } from "./oauth-helper";
import { QUESTIONS } from "../src/sales";

/**
 * The data matrix (book lesson 19.12): act as company A against every table
 * and every tool, with company B's data sitting in the same tables, and check
 * that nothing of B's ever comes back and nothing of A's can be written as B.
 * Then check the database settings that make that true.
 */

// Step 7 adds tenants and company_settings, step 8 the policy documents and
// passages (with their embeddings): the same rules apply to all of them.
const BUSINESS_TABLES = [
  "customers", "categories", "products", "orders", "order_items", "staging.flat_sales",
  "tenants", "company_settings", "policy_documents", "policy_passages",
];

/** One policy document with one rule, inserted as the owner with the company set. */
async function addPolicy(db: { query: (sql: string, params: unknown[]) => Promise<unknown> }, orgId: string, rule: string) {
  await db.query(`insert into policy_documents (org_id, slug, title) values ($1, 'discounts', 'Discounts')`, [orgId]);
  // A constant vector is enough here: this file checks who can SEE rows, not ranking.
  await db.query(
    `insert into policy_passages (org_id, document_id, line, content, embedding)
     select $1, document_id, 1, $2, array_fill(0.1::real, array[1024])::vector
       from policy_documents where org_id = $1 and slug = 'discounts'`,
    [orgId, rule],
  );
}
const B_MARKER = "Zed Only-B Traders";

let orgA = "";
let orgB = "";
let tokenA = "";

describe.skipIf(!hasTestDb)("step 08 data matrix", () => {
  beforeAll(async () => {
    const clientId = await registerClient();
    const a = await signUp("CompanyA");
    const b = await signUp("CompanyB");
    orgA = await companyOf(a.userId);
    orgB = await companyOf(b.userId);
    tokenA = await connect(a, clientId);
    await insertFixture(orgA);
    await insertFixture(orgB);
    {
      // A also has a settings row and a tier row, so every table has A's rows.
      const db = await connectAs("owner");
      try {
        await db.query("begin");
        await db.query("select set_config('app.tenant_id', $1, true)", [orgA]);
        await db.query(`insert into company_settings (org_id, currency) values ($1, 'AED')`, [orgA]);
        await db.query(`insert into tenants (org_id, tier) values ($1, 'shared')`, [orgA]);
        await addPolicy(db, orgA, "A salesperson may give up to 15% discount.");
        await db.query("commit");
      } finally {
        await db.end();
      }
    }
    // B also has a customer and an order that A must never see.
    const db = await connectAs("owner");
    try {
      await db.query("begin");
      await db.query("select set_config('app.tenant_id', $1, true)", [orgB]);
      await db.query(`insert into customers (org_id, name, email, city) values ($1, $2, 'zed@b.example', 'Quetta')`, [orgB, B_MARKER]);
      // B's own settings (a currency A must never see) and an explicit tier row.
      await db.query(`insert into company_settings (org_id, currency) values ($1, 'ZZZ')`, [orgB]);
      await db.query(`insert into tenants (org_id, tier) values ($1, 'shared')`, [orgB]);
      // B's own policy rule: the most similar text to any discount question.
      await addPolicy(db, orgB, `${B_MARKER} discount rule: a salesperson may give a discount of up to 3%.`);
      await db.query(
        `insert into orders (org_id, order_ref, customer_id, order_date)
         select $1, 'SO-B-SECRET', customer_id, '2026-02-10' from customers where org_id = $1 and email = 'zed@b.example'`,
        [orgB],
      );
      await db.query(
        `insert into order_items (org_id, order_id, product_id, quantity, unit_price)
         select $1, o.order_id, p.product_id, 100, 9000 from orders o, products p
          where o.org_id = $1 and o.order_ref = 'SO-B-SECRET' and p.org_id = $1 and p.name = 'Cold Box'`,
        [orgB],
      );
      await db.query("commit");
    } finally {
      await db.end();
    }
  });

  // --- every tool, as company A -------------------------------------------
  const readCalls: [string, Record<string, unknown>][] = [
    ["describe_schema", {}],
    ...QUESTIONS.map((q) => ["answer_business_question", { question: q, limit: 20 }] as [string, Record<string, unknown>]),
    ["compare_designs", { comparison: "revenue_by_city" }],
    ["compare_designs", { comparison: "customer_count" }],
    ["compare_designs", { comparison: "units_sold" }],
    ["list_orders", { limit: 50 }],
    ["get_sales_summary", { group_by: "month" }],
    ["get_sales_summary", { group_by: "product" }],
    ["get_sales_summary", { group_by: "customer" }],
    ["get_company_settings", {}],
    ["list_my_companies", {}],
    ["search_sales_policy", { question: "How much discount may a salesperson give?" }],
    ["find_products", { need: "something to keep things cold" }],
  ];

  it.each(readCalls)("%s %j returns nothing of company B", async (tool, args) => {
    const { body } = await callTool(tool, args, bearer(tokenA));
    expect(body.result.isError).toBeFalsy();
    const seen = JSON.stringify(body.result);
    expect(seen).not.toContain(B_MARKER);
    expect(seen).not.toContain("SO-B-SECRET");
    expect(seen).not.toContain("Quetta");
    expect(seen).not.toContain("ZZZ");
  });

  it("company A's totals are exactly its own", async () => {
    const { body } = await callTool("answer_business_question", { question: "average_order_value" }, bearer(tokenA));
    expect(body.result.structuredContent.rows).toEqual([{ orders: 3, revenue: 28800, average_order_value: 9600 }]);
  });

  it("create_order can't use company B's customer, and says so the same way as for a made-up one", async () => {
    const theirs = await callTool("create_order", { customer: B_MARKER, items: [{ product: "Tape", quantity: 1 }] }, bearer(tokenA));
    const madeUp = await callTool("create_order", { customer: "Nobody Made Up", items: [{ product: "Tape", quantity: 1 }] }, bearer(tokenA));
    expect(theirs.body.result.isError).toBe(true);
    const normalise = (t: string) => t.replace(/"[^"]*"/, "<name>");
    expect(normalise(theirs.body.result.content[0].text)).toBe(normalise(madeUp.body.result.content[0].text));
  });

  // --- every table, as the connector role ------------------------------------
  it.each(BUSINESS_TABLES)("connector with NO company set sees no rows in %s", async (table) => {
    const db = await connectAs("app");
    try {
      const { rows } = await db.query(`select count(*)::int as n from ${table}`);
      expect(rows[0].n).toBe(0);
    } finally {
      await db.end();
    }
  });

  it.each(BUSINESS_TABLES)("connector acting as A sees only A's rows in %s", async (table) => {
    const db = await connectAs("app");
    try {
      await db.query("begin");
      await db.query("select set_config('app.tenant_id', $1, true)", [orgA]);
      const { rows } = await db.query(`select count(*)::int as n, count(*) filter (where org_id <> $1)::int as other from ${table}`, [orgA]);
      expect(rows[0].n).toBeGreaterThan(0);
      expect(rows[0].other).toBe(0);
      await db.query("rollback");
    } finally {
      await db.end();
    }
  });

  it("connector acting as A can't write a row for B (WITH CHECK)", async () => {
    const db = await connectAs("app");
    try {
      await db.query("begin");
      await db.query("select set_config('app.tenant_id', $1, true)", [orgA]);
      await expect(db.query(`insert into categories (org_id, name) values ($1, 'Smuggled')`, [orgB])).rejects.toThrow(/row-level security/);
      await db.query("rollback");
      await db.query("begin");
      await db.query("select set_config('app.tenant_id', $1, true)", [orgA]);
      await expect(db.query(`update categories set org_id = $1 where name = 'Packaging'`, [orgB])).rejects.toThrow(/row-level security/);
      await db.query("rollback");
    } finally {
      await db.end();
    }
  });

  it("connector can't TRUNCATE, create tables, or read migration and 1NF/2NF tables", async () => {
    for (const sql of [
      "truncate orders",
      "create table sneaky (x int)",
      "select * from schema_migrations",
      "select * from staging.sales_1nf",
      "select * from staging.orders_2nf",
    ]) {
      const db = await connectAs("app");
      try {
        await expect(db.query(sql), sql).rejects.toThrow(/permission denied/);
      } finally {
        await db.end();
      }
    }
  });

  // --- the settings that make the above true --------------------------------
  it("no role holds TRUNCATE on any business table, not even the owner", async () => {
    // Read the access lists directly: a superuser test database would ignore
    // them, but on Neon the owner is not a superuser, so the list is the truth.
    const db = await connectAs("owner");
    try {
      const { rows } = await db.query(
        `select c.oid::regclass::text as t, c.relacl is null as default_acl,
                exists (select 1 from aclexplode(c.relacl) a where a.privilege_type = 'TRUNCATE') as has_truncate
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where (n.nspname, c.relname) in (('public','customers'),('public','categories'),('public','products'),
                                           ('public','orders'),('public','order_items'),('staging','flat_sales'),
                                           ('public','tenants'),('public','company_settings'),
                                           ('public','policy_documents'),('public','policy_passages'))`,
      );
      expect(rows).toHaveLength(10);
      for (const r of rows) {
        expect(r.default_acl, r.t).toBe(false);
        expect(r.has_truncate, r.t).toBe(false);
      }
    } finally {
      await db.end();
    }
  });

  it("row-level security is ENABLED and FORCED on every business table", async () => {
    const db = await connectAs("owner");
    try {
      const { rows } = await db.query(
        `select n.nspname || '.' || c.relname as t, c.relrowsecurity as enabled, c.relforcerowsecurity as forced
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where c.relkind = 'r' and n.nspname in ('public', 'staging')
            and c.relname in ('customers','categories','products','orders','order_items','flat_sales','tenants','company_settings',
                              'policy_documents','policy_passages')`,
      );
      expect(rows).toHaveLength(10);
      for (const r of rows) expect([r.t, r.enabled, r.forced]).toEqual([r.t, true, true]);
    } finally {
      await db.end();
    }
  });

  it("every policy has both USING and WITH CHECK on app.tenant_id", async () => {
    const db = await connectAs("owner");
    try {
      const { rows } = await db.query(`select tablename, qual, with_check from pg_policies where schemaname in ('public','staging')`);
      expect(rows.length).toBeGreaterThanOrEqual(10);
      for (const r of rows) {
        expect(r.qual, r.tablename).toContain("app.tenant_id");
        expect(r.with_check, r.tablename).toContain("app.tenant_id");
      }
    } finally {
      await db.end();
    }
  });

  it("the connector role has no BYPASSRLS, superuser, CREATEROLE or CREATEDB, and belongs to no role", async () => {
    const db = await connectAs("app");
    try {
      const { rows } = await db.query(
        `select rolbypassrls, rolsuper, rolcreaterole, rolcreatedb,
                (select count(*)::int from pg_auth_members m where m.member = r.oid) as memberships
           from pg_roles r where rolname = current_user`,
      );
      // On Neon, a role made in the console fails this: it joins neon_superuser.
      expect(rows[0]).toEqual({
        rolbypassrls: false,
        rolsuper: false,
        rolcreaterole: false,
        rolcreatedb: false,
        memberships: 0,
      });
    } finally {
      await db.end();
    }
  });

  it("no SECURITY DEFINER functions, unsafe views or materialized views the connector could use", async () => {
    const db = await connectAs("owner");
    try {
      const definer = await db.query(
        `select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname in ('public','staging') and p.prosecdef`,
      );
      expect(definer.rows).toEqual([]);
      const views = await db.query(
        `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname in ('public','staging') and c.relkind = 'v'
            and not coalesce('security_invoker=true' = any(c.reloptions), false)`,
      );
      expect(views.rows).toEqual([]);
      const matviews = await db.query(`select matviewname from pg_matviews where schemaname in ('public','staging')`);
      expect(matviews.rows).toEqual([]);
    } finally {
      await db.end();
    }
  });
});
