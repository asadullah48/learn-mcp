// Fills YOUR company with the client's stockroom (Abdul Samad's business, see
// CLIENT.md), so the demo and his acceptance tests start from items he knows.
// Run with: npm run seed:demo -- <your-org-id>
// Find your org id with the list_my_companies tool. Safe to re-run: it stops
// if your company already has products.
//
// Row-level security is FORCED, so even this owner script names the company
// with set_config before every write, and puts org_id in every row.
//
// The ITEMS and SUPPLIER NAMES come from the client interview (CLIENT.md).
// The SKUs, prices, reorder levels and opening stock are EXAMPLE numbers made
// up for the demo: replace them with the client's real figures before he
// relies on them. No supplier email or phone is stored.
import pg from "pg";

const [orgId] = process.argv.slice(2);
if (!orgId || !/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) {
  console.error("Usage: npm run seed:demo -- <your-org-id>");
  process.exit(1);
}
const url = process.env.MIGRATION_DATABASE_URL;
if (!url) {
  console.error("MIGRATION_DATABASE_URL is not set. Put the OWNER connection string in .env (never in code or git).");
  process.exit(1);
}

// [name, email, lead time in days]  (lead times are examples)
const SUPPLIERS = [
  ["Bismillah Packaging", null, 3],
  ["Karachi Poly Bag Centre", null, 2],
  ["United Carton Suppliers", null, 4],
];
// [sku, name, unit, unit cost (PKR, example), reorder level, reorder qty, supplier index or null, opening stock]
const PRODUCTS = [
  ["THR-BLK", "Sewing thread cone, black", "cone", 180, 40, 120, null, 25],
  ["THR-WHT", "Sewing thread cone, white", "cone", 180, 40, 120, null, 90],
  ["THR-NVY", "Sewing thread cone, navy", "cone", 190, 20, 60, null, 30],
  ["LBL-MAIN", "Main woven label", "pcs", 4, 2000, 5000, 0, 1500],
  ["LBL-SIZE", "Size label", "pcs", 2, 2000, 5000, 0, 6000],
  ["STK-BAR", "Barcode sticker", "pcs", 1, 1000, 5000, 0, 0],
  ["PB-S", "Poly bag small", "pcs", 6, 500, 2000, 1, 1800],
  ["PB-L", "Poly bag large", "pcs", 9, 500, 2000, 1, 300],
  ["CTN-M", "Export carton medium", "pcs", 140, 50, 200, 2, 120],
  ["CTN-L", "Export carton large", "pcs", 170, 50, 200, 2, 35],
  ["TAPE-48", "Packing tape 48mm", "roll", 150, 20, 100, 0, 12],
];
// Some goods that went out to production in the last weeks, so the history
// and the dashboard aren't flat: [sku, qty]
const SALES = [["THR-BLK", 15], ["THR-WHT", 30], ["LBL-MAIN", 500], ["PB-S", 400], ["CTN-M", 30], ["TAPE-48", 6]];

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query("begin");
  await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
  const existing = await client.query("select count(*)::int as n from products where org_id = $1", [orgId]);
  if (existing.rows[0].n > 0) {
    console.log(`Company ${orgId} already has ${existing.rows[0].n} products. Nothing to do.`);
    await client.query("rollback");
    process.exit(0);
  }
  const supplierIds = [];
  for (const [name, email, lead] of SUPPLIERS) {
    const { rows } = await client.query(
      `insert into suppliers (org_id, name, email, lead_time_days) values ($1, $2, $3, $4) returning supplier_id`,
      [orgId, name, email, lead],
    );
    supplierIds.push(rows[0].supplier_id);
  }
  const productIds = {};
  for (const [sku, name, unit, cost, level, qty, sup] of PRODUCTS) {
    const { rows } = await client.query(
      `insert into products (org_id, sku, name, unit, unit_cost, reorder_level, reorder_qty, supplier_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning product_id`,
      [orgId, sku, name, unit, cost, level, qty, sup === null ? null : supplierIds[sup]],
    );
    productIds[sku] = rows[0].product_id;
  }
  // Opening stock as one dated count, then the sales: on hand = opening - sales.
  for (const [sku, , , , , , , opening] of PRODUCTS) {
    const sold = SALES.filter(([s]) => s === sku).reduce((t, [, q]) => t + q, 0);
    if (opening + sold === 0) continue;
    await client.query(
      `insert into stock_movements (org_id, product_id, quantity, reason, ref, note, created_by, created_at)
       values ($1, $2, $3, 'count', 'SEED-OPENING', 'Opening stock (example data)', 'seed-demo', now() - interval '30 days')`,
      [orgId, productIds[sku], opening + sold],
    );
  }
  for (const [i, [sku, qty]] of SALES.entries()) {
    await client.query(
      `insert into stock_movements (org_id, product_id, quantity, reason, ref, created_by, created_at)
       values ($1, $2, $3, 'sale', $4, 'seed-demo', now() - ($5 || ' days')::interval)`,
      [orgId, productIds[sku], -qty, `SEED-SALE-${i + 1}`, String(20 - i * 3)],
    );
  }
  await client.query(
    `insert into company_settings (org_id, currency, delivery_reminder_days) values ($1, 'PKR', 3) on conflict (org_id) do nothing`,
    [orgId],
  );
  await client.query("commit");
  console.log(`Seeded company ${orgId}: ${SUPPLIERS.length} suppliers, ${PRODUCTS.length} products, opening stock and ${SALES.length} sales.`);
  console.log("Low or out of stock now: THR-BLK, LBL-MAIN, STK-BAR, PB-L, CTN-L, TAPE-48 (try open_reorder_form).");
} catch (err) {
  await client.query("rollback").catch(() => {});
  console.error(`FAILED ${err.message}`);
  process.exitCode = 1;
} finally {
  await client.end();
}
