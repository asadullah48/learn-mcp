// Copies the demo company's sample data into YOUR company, so your signed-in
// account sees sales data.
// Run with: npm run seed:mine -- <your-org-id>
// Find your org ID with the list_company_members tool, or in the D1
// "organization" table. Safe to re-run: it stops if your company has orders.
//
// Step 6: row-level security is FORCED, so even this owner script must name
// a company before it can see or write rows. It reads the demo company's rows
// with app.tenant_id = demo, then writes your copy with app.tenant_id = you,
// all in one transaction.
import pg from "pg";

const DEMO = "org_demo_stockroom";
const [orgId, flag, dedicatedName] = process.argv.slice(2);
const usage = "Usage: npm run seed:mine -- <your-org-id>   or   <org-id> --dedicated <NAME> (e.g. ENTERPRISE)";
if (!orgId || !/^[A-Za-z0-9_-]{1,64}$/.test(orgId) || orgId === DEMO) {
  console.error(usage);
  process.exit(1);
}
// Step 7: --dedicated ENTERPRISE seeds the company's OWN database instead of
// the shared one. Every database got the demo company from the migrations.
let urlKey = "MIGRATION_DATABASE_URL";
if (flag !== undefined) {
  if (flag !== "--dedicated" || !/^[A-Z0-9_]{1,40}$/.test(dedicatedName ?? "")) {
    console.error(usage);
    process.exit(1);
  }
  urlKey = `DEDICATED_${dedicatedName}_MIGRATION_DATABASE_URL`;
}
const url = process.env[urlKey];
if (!url) {
  console.error(`${urlKey} is not set. Put the OWNER connection string in .env.`);
  process.exit(1);
}

const client = new pg.Client({ connectionString: url });
await client.connect();
const asTenant = (id) => client.query("select set_config('app.tenant_id', $1, true)", [id]);

try {
  await client.query("begin");

  await asTenant(orgId);
  // The Neon owner can bypass row-level security, so name the company in
  // every read too, not only in set_config.
  const existing = await client.query("select count(*)::int as n from orders where org_id = $1", [orgId]);
  if (existing.rows[0].n > 0) {
    console.log(`Company ${orgId} already has ${existing.rows[0].n} orders. Nothing to do.`);
    await client.query("rollback");
    process.exit(0);
  }

  // 1. Read the demo company's data (natural keys only, no ids).
  await asTenant(DEMO);
  const flat = (await client.query(
    `select order_ref, order_date::text, customer_name, customer_email, customer_city, product_name,
            product_description, category, unit_price, quantity
       from staging.flat_sales where org_id = $1 order by line_id`, [DEMO])).rows;
  const categories = (await client.query("select name from categories where org_id = $1 order by name", [DEMO])).rows;
  const customers = (await client.query("select name, email, city from customers where org_id = $1 order by customer_id", [DEMO])).rows;
  const products = (await client.query(
    `select p.name, p.description, p.list_price, c.name as category
       from products p join categories c on c.org_id = p.org_id and c.category_id = p.category_id
      where p.org_id = $1
      order by p.product_id`, [DEMO])).rows;
  const orders = (await client.query(
    `select o.order_ref, o.order_date::text, c.email
       from orders o join customers c on c.org_id = o.org_id and c.customer_id = o.customer_id
      where o.org_id = $1
      order by o.order_id`, [DEMO])).rows;
  const items = (await client.query(
    `select o.order_ref, p.name as product, i.quantity, i.unit_price
       from order_items i
       join orders o on o.org_id = i.org_id and o.order_id = i.order_id
       join products p on p.org_id = i.org_id and p.product_id = i.product_id
      where i.org_id = $1`, [DEMO])).rows;

  // 2. Write the copy as your company. Foreign keys are looked up by natural key.
  await asTenant(orgId);
  for (const r of flat) {
    await client.query(
      `insert into staging.flat_sales (org_id, order_ref, order_date, customer_name, customer_email, customer_city,
         product_name, product_description, category, unit_price, quantity)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [orgId, ...Object.values(r)]);
  }
  for (const c of categories) await client.query("insert into categories (org_id, name) values ($1, $2)", [orgId, c.name]);
  for (const c of customers) {
    await client.query("insert into customers (org_id, name, email, city) values ($1, $2, $3, $4)", [orgId, c.name, c.email, c.city]);
  }
  for (const p of products) {
    await client.query(
      `insert into products (org_id, category_id, name, description, list_price)
       select $1, category_id, $2, $3, $4 from categories where org_id = $1 and name = $5`,
      [orgId, p.name, p.description, p.list_price, p.category]);
  }
  for (const o of orders) {
    await client.query(
      `insert into orders (org_id, order_ref, customer_id, order_date)
       select $1, $2, customer_id, $3 from customers where org_id = $1 and email = $4`,
      [orgId, o.order_ref, o.order_date, o.email]);
  }
  for (const i of items) {
    await client.query(
      `insert into order_items (org_id, order_id, product_id, quantity, unit_price)
       select $1, o.order_id, p.product_id, $4, $5
         from orders o, products p
        where o.org_id = $1 and o.order_ref = $2 and p.org_id = $1 and p.name = $3`,
      [orgId, i.order_ref, i.product, i.quantity, i.unit_price]);
  }
  await client.query("commit");
  console.log(`Copied the sample data into ${orgId}: ${orders.length} orders, ${items.length} order lines.`);
} catch (err) {
  await client.query("rollback").catch(() => {});
  console.error(`Seed failed: ${err.message}`);
  process.exitCode = 1;
} finally {
  await client.end();
}
