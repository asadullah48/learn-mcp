import { env } from "cloudflare:workers";
import { Client } from "pg";

/** True when a throwaway test database is configured (see vitest.config.ts). */
export const hasTestDb = Boolean(env.TEST_OWNER_DATABASE_URL);

export type TestRole = "owner" | "app";

/** A connection as the OWNER role (fixtures, checks) or the CONNECTOR role (what the Worker uses). */
export async function connectAs(role: TestRole): Promise<Client> {
  const db = new Client({ connectionString: role === "owner" ? env.TEST_OWNER_DATABASE_URL : env.TEST_APP_DATABASE_URL });
  db.on("error", () => {}); // see src/db.ts
  await db.connect();
  return db;
}

export async function companyOf(userId: string): Promise<string> {
  const row = await env.AUTH_DB.prepare(`SELECT "organizationId" FROM "member" WHERE "userId" = ?`)
    .bind(userId)
    .first<{ organizationId: string }>();
  return row!.organizationId;
}

export async function addMember(orgId: string, userId: string, role: "admin" | "member") {
  await env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

export async function setRole(orgId: string, userId: string, role: "admin" | "member") {
  await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?`).bind(role, orgId, userId).run();
}

export async function removeFromCompany(orgId: string, userId: string) {
  await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?`).bind(orgId, userId).run();
}

/** Runs queries as the owner, inside one transaction with the company set (RLS is forced, even for the owner). */
export async function asCompany<T>(orgId: string, fn: (q: (sql: string, params?: unknown[]) => Promise<any>) => Promise<T>): Promise<T> {
  const db = await connectAs("owner");
  try {
    await db.query("begin");
    await db.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn((sql, params = []) => db.query(sql, params));
    await db.query("commit");
    return result;
  } catch (err) {
    await db.query("rollback");
    throw err;
  } finally {
    await db.end();
  }
}

/**
 * Small, known inventory for one company, so tests can check exact answers:
 *   Suppliers: Karachi Packaging (lead 5 days), Lahore Cold Chain (lead 10)
 *   TAPE-48   Packing tape 48mm  cost 150   reorder at 20 (qty 100)  Karachi Packaging   on hand 12  -> LOW
 *   BOX-L     Carton large       cost 80    reorder at 50 (qty 200)  Karachi Packaging   on hand 300 -> OK
 *   ICE-PACK  Gel ice pack       cost 250   reorder at 10 (qty 40)   Lahore Cold Chain   on hand 0   -> OUT
 *   LABEL-A6  Shipping label A6  cost 2     reorder at 0  (qty 1)    no supplier         on hand 500 -> OK
 * Stock value 12*150 + 300*80 + 0 + 500*2 = 26,800. `marker` is added to a
 * supplier's name, so cross-tenant tests can prove where data came from.
 */
export async function insertFixture(orgId: string, marker = ""): Promise<void> {
  await asCompany(orgId, async (q) => {
    await q(`insert into suppliers (org_id, name, email, lead_time_days) values
               ($1, $2, 'orders@karachi-pack.example', 5), ($1, 'Lahore Cold Chain', null, 10)`, [orgId, `Karachi Packaging${marker}`]);
    await q(
      `insert into products (org_id, sku, name, unit, unit_cost, reorder_level, reorder_qty, supplier_id)
       select $1, v.sku, v.name, 'pcs', v.cost, v.lvl, v.qty, s.supplier_id
         from (values ('TAPE-48', 'Packing tape 48mm', 150, 20, 100, $2),
                      ('BOX-L', 'Carton large', 80, 50, 200, $2),
                      ('ICE-PACK', 'Gel ice pack', 250, 10, 40, 'Lahore Cold Chain'),
                      ('LABEL-A6', 'Shipping label A6', 2, 0, 1, null)) v(sku, name, cost, lvl, qty, supplier)
         left join suppliers s on s.org_id = $1 and s.name = v.supplier`,
      [orgId, `Karachi Packaging${marker}`],
    );
    await q(
      `insert into stock_movements (org_id, product_id, quantity, reason, created_by)
       select $1, p.product_id, v.qty, 'receipt', 'fixture'
         from (values ('TAPE-48', 12), ('BOX-L', 300), ('LABEL-A6', 500)) v(sku, qty)
         join products p on p.org_id = $1 and p.sku = v.sku`,
      [orgId],
    );
  });
}

/** Stock on hand for one SKU, read as the owner (for checks only). */
export async function onHand(orgId: string, sku: string): Promise<number> {
  return asCompany(orgId, async (q) => {
    const { rows } = await q(
      `select coalesce(sum(m.quantity), 0)::int as n from stock_movements m join products p on p.org_id = $1 and p.product_id = m.product_id
        where m.org_id = $1 and p.sku = $2`,
      [orgId, sku],
    );
    return rows[0].n as number;
  });
}
