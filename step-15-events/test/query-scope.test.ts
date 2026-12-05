import { beforeAll, describe, expect, it } from "vitest";
import type { Client } from "pg";
import { connectAs, hasTestDb, insertFixture } from "./helpers";
import { nearestPassages, nearestProducts } from "../src/policies";
import { testEmbed, toVectorLiteral } from "../src/retrieval";
import { COMPARISONS, QUESTIONS, SUMMARY_GROUPS, answerQuestion, compareDesigns, createOrder, listOrders, salesSummary } from "../src/sales";

/**
 * The query check (book lesson 19.12, the bug the data matrix can't see).
 *
 * Row-level security hides company B's rows even from a query that forgot
 * `org_id = $1`, so the data matrix stays green. Here we take that safety net
 * away: inside one transaction the OWNER turns row-level security off, runs
 * every tool's queries for company A, checks nothing of B's comes back, and
 * then rolls back, so RLS is never really off for anyone else.
 * If this fails, a query relies on RLS alone and needs its own org_id filter.
 * (scripts/check-query-scope.mjs checks the same thing without a database.)
 */

const TABLES = [
  "categories", "customers", "products", "orders", "order_items", "staging.flat_sales",
  "tenants", "company_settings", "policy_documents", "policy_passages",
];
const B_MARKER = "Zed Only-B Traders";
const orgA = `qa-${crypto.randomUUID()}`;
const orgB = `qb-${crypto.randomUUID()}`;

/** Runs fn as the owner with row-level security switched off, then rolls back. */
async function withoutRls(fn: (db: Client) => Promise<void>): Promise<void> {
  const db = await connectAs("owner");
  try {
    await db.query("begin");
    // One lock statement takes every table at once, in a fixed order.
    await db.query(`lock table ${TABLES.join(", ")} in access exclusive mode`);
    for (const t of TABLES) await db.query(`alter table ${t} disable row level security`);
    await fn(db);
  } finally {
    await db.query("rollback").catch(() => {});
    await db.end();
  }
}

function expectNoB(result: unknown) {
  const seen = JSON.stringify(result);
  expect(seen).not.toContain(B_MARKER);
  expect(seen).not.toContain("SO-B-SECRET");
  expect(seen).not.toContain("Quetta");
}

describe.skipIf(!hasTestDb)("step 08 query check (row-level security off)", () => {
  beforeAll(async () => {
    await insertFixture(orgA);
    await insertFixture(orgB);
    const db = await connectAs("owner");
    try {
      await db.query("begin");
      await db.query("select set_config('app.tenant_id', $1, true)", [orgB]);
      await db.query(`insert into customers (org_id, name, email, city) values ($1, $2, 'zed@b.example', 'Quetta')`, [orgB, B_MARKER]);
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

  it("every read query filters by company on its own", async () => {
    await withoutRls(async (db) => {
      for (const q of QUESTIONS) expectNoB(await answerQuestion(db, orgA, q, { limit: 50 }));
      for (const g of SUMMARY_GROUPS) expectNoB(await salesSummary(db, orgA, g, {}));
      for (const c of COMPARISONS) expectNoB(await compareDesigns(db, orgA, c));
      const page = await listOrders(db, orgA, { limit: 50 });
      expect(page.orders).toHaveLength(3); // A's own three orders, no more
      expectNoB(page);
    });
  });

  it("policy and product search return only company A's rows even with row-level security off", async () => {
    const question = "How much discount may a salesperson give?";
    const vector = testEmbed(question);
    await withoutRls(async (db) => {
      // B owns the passage that matches the question EXACTLY; A owns a weaker one.
      for (const [org, rule] of [[orgA, "Discounts need manager approval."], [orgB, question]] as const) {
        await db.query(`insert into policy_documents (org_id, slug, title) values ($1, 'discounts', 'Discounts')`, [org]);
        await db.query(
          `insert into policy_passages (org_id, document_id, line, content, embedding)
           select $1, document_id, 1, $2, $3::vector from policy_documents where org_id = $1 and slug = 'discounts'`,
          [org, rule, toVectorLiteral(testEmbed(rule))],
        );
      }
      await db.query(`update products set description_embedding = $2::vector where org_id = $1`, [orgB, toVectorLiteral(vector)]);
      const passages = await nearestPassages(db, orgA, vector, 10);
      expect(passages.map((p) => p.text)).toEqual(["Discounts need manager approval."]);
      expect(await nearestProducts(db, orgA, vector, 10)).toEqual([]); // A's products have no embeddings yet
    });
  });

  it("create_order can't find company B's customer even with row-level security off", async () => {
    await withoutRls(async (db) => {
      await expect(
        createOrder(db, orgA, { customerName: B_MARKER, items: [{ product: "Tape", quantity: 1 }] }),
      ).rejects.toThrow(/No customer named/);
    });
  });
});
