import { env } from "cloudflare:workers";
import { Client } from "pg";

/** True when a throwaway test database is configured (see vitest.config.ts). */
export const hasTestDb = Boolean(env.TEST_OWNER_DATABASE_URL);

export type TestRole = "owner" | "app" | "dedicated-owner" | "dedicated-app";

const URLS: Record<TestRole, () => string> = {
  owner: () => env.TEST_OWNER_DATABASE_URL,
  app: () => env.TEST_APP_DATABASE_URL,
  "dedicated-owner": () => env.TEST_DEDICATED_OWNER_DATABASE_URL,
  "dedicated-app": () => env.TEST_DEDICATED_APP_DATABASE_URL,
};

/**
 * A connection as the OWNER role (fixtures, catalog checks) or the CONNECTOR
 * role, on the shared database or (step 7) the dedicated enterprise database.
 */
export async function connectAs(role: TestRole): Promise<Client> {
  const db = new Client({ connectionString: URLS[role]() });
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
  await env.AUTH_DB.prepare(
    `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

/**
 * Small, known sales data for one company, so tests can check exact answers:
 *   SO-1  2026-01-10  Ali Store (Lahore)    2 x Cold Box @ 8500 + 10 x Tape @ 180  = 18,800
 *   SO-2  2026-02-05  Bilal Mart (Karachi)  1 x Cold Box @ 9000                   =  9,000
 *   SO-3  2026-02-20  Ali Store (Lahore)    5 x Tape @ 200                        =  1,000
 * Total 28,800 over 3 orders. The spreadsheet copy puts Ali Store in Karachi
 * once, and one row crams two products into one cell.
 */
export async function insertFixture(orgId: string, where: "shared" | "dedicated" = "shared"): Promise<void> {
  const db = await connectAs(where === "shared" ? "owner" : "dedicated-owner");
  try {
    await db.query("begin");
    // Row-level security is FORCED, so even the owner must name the company.
    await db.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    const q = (sql: string) => db.query(sql, [orgId]);
    await q(`insert into categories (org_id, name) values ($1, 'Cold chain'), ($1, 'Packaging')`);
    await q(`insert into customers (org_id, name, email, city) values
               ($1, 'Ali Store', 'ali@store.example', 'Lahore'),
               ($1, 'Bilal Mart', 'bilal@mart.example', 'Karachi')`);
    await q(`insert into products (org_id, category_id, name, list_price)
             select $1, category_id, v.name, v.price
             from (values ('Cold Box', 'Cold chain', 9000), ('Tape', 'Packaging', 200)) v(name, cat, price)
             join categories c on c.org_id = $1 and c.name = v.cat`);
    await q(`insert into orders (org_id, order_ref, customer_id, order_date)
             select $1, v.ref, c.customer_id, v.d::date
             from (values ('SO-1', 'ali@store.example', '2026-01-10'),
                          ('SO-2', 'bilal@mart.example', '2026-02-05'),
                          ('SO-3', 'ali@store.example', '2026-02-20')) v(ref, email, d)
             join customers c on c.org_id = $1 and c.email = v.email`);
    await q(`insert into order_items (org_id, order_id, product_id, quantity, unit_price)
             select $1, o.order_id, p.product_id, v.qty, v.price
             from (values ('SO-1', 'Cold Box', 2, 8500), ('SO-1', 'Tape', 10, 180),
                          ('SO-2', 'Cold Box', 1, 9000), ('SO-3', 'Tape', 5, 200)) v(ref, product, qty, price)
             join orders o on o.org_id = $1 and o.order_ref = v.ref
             join products p on p.org_id = $1 and p.name = v.product`);
    await q(`insert into staging.flat_sales (org_id, order_ref, order_date, customer_name, customer_email,
               customer_city, product_name, category, unit_price, quantity) values
               ($1, 'SO-1', '2026-01-10', 'Ali Store', 'ali@store.example', 'Lahore', 'Cold Box; Tape', 'Cold chain; Packaging', '8500; 180', '2; 10'),
               ($1, 'SO-2', '2026-02-05', 'Bilal Mart', 'bilal@mart.example', 'Karachi', 'Cold Box', 'Cold chain', '9000', '1'),
               ($1, 'SO-3', '2026-02-20', 'Ali Store', 'ali@store.example', 'Karachi', 'Tape', 'Packaging', '200', '5')`);
    await db.query("commit");
  } catch (err) {
    await db.query("rollback");
    throw err;
  } finally {
    await db.end();
  }
}
