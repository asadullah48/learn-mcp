// Copies the demo company's sample data into YOUR company, so your signed-in
// account sees sales data.
// Run with: npm run seed:mine -- <your-org-id>
// Find your org ID with the list_company_members tool from step 4, or in the
// D1 "organization" table. Safe to re-run: it stops if your company already
// has orders.
import pg from "pg";

const DEMO = "org_demo_stockroom";
const orgId = process.argv[2];
if (!orgId || !/^[A-Za-z0-9_-]{1,64}$/.test(orgId) || orgId === DEMO) {
  console.error("Usage: npm run seed:mine -- <your-org-id>");
  process.exit(1);
}
if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set. Put it in .dev.vars.");
  process.exit(1);
}

// One statement per entry, because parameters ($1, $2) work one statement at
// a time. Foreign keys are matched by natural key, like migration 0005.
const steps = [
  `insert into staging.flat_sales (org_id, order_ref, order_date, customer_name,
     customer_email, customer_city, product_name, product_description, category,
     unit_price, quantity)
   select $1, order_ref, order_date, customer_name, customer_email, customer_city,
     product_name, product_description, category, unit_price, quantity
   from staging.flat_sales where org_id = $2 order by line_id`,
  `insert into categories (org_id, name)
   select $1, name from categories where org_id = $2 order by name`,
  `insert into customers (org_id, name, email, city)
   select $1, name, email, city from customers where org_id = $2 order by customer_id`,
  `insert into products (org_id, category_id, name, description, list_price)
   select $1, mc.category_id, p.name, p.description, p.list_price
   from products p
   join categories dc on dc.org_id = p.org_id and dc.category_id = p.category_id
   join categories mc on mc.org_id = $1 and mc.name = dc.name
   where p.org_id = $2 order by p.product_id`,
  `insert into orders (org_id, order_ref, customer_id, order_date)
   select $1, o.order_ref, mc.customer_id, o.order_date
   from orders o
   join customers dc on dc.org_id = o.org_id and dc.customer_id = o.customer_id
   join customers mc on mc.org_id = $1 and mc.email = dc.email
   where o.org_id = $2 order by o.order_id`,
  `insert into order_items (org_id, order_id, product_id, quantity, unit_price)
   select $1, mo.order_id, mp.product_id, i.quantity, i.unit_price
   from order_items i
   join orders   dorder on dorder.org_id = i.org_id and dorder.order_id = i.order_id
   join orders   mo on mo.org_id = $1 and mo.order_ref = dorder.order_ref
   join products dp on dp.org_id = i.org_id and dp.product_id = i.product_id
   join products mp on mp.org_id = $1 and mp.name = dp.name
   where i.org_id = $2`,
];

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  const { rows } = await client.query(
    "select count(*)::int as n from orders where org_id = $1", [orgId]);
  if (rows[0].n > 0) {
    console.log(`Company ${orgId} already has ${rows[0].n} orders. Nothing to do.`);
  } else {
    await client.query("begin");
    for (const sql of steps) await client.query(sql, [orgId, DEMO]);
    await client.query("commit");
    const c = await client.query("select count(*)::int as n from orders where org_id = $1", [orgId]);
    console.log(`Copied the sample data into ${orgId}: ${c.rows[0].n} orders.`);
  }
} catch (err) {
  await client.query("rollback").catch(() => {});
  console.error(`Seed failed: ${err.message}`);
  process.exitCode = 1;
} finally {
  await client.end();
}
