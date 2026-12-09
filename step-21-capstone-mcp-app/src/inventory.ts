import type { Client } from "pg";

/**
 * Stockroom Inventory: products, suppliers and stock.
 *
 * Every function takes the `db` that forTenant() opened (company already set
 * for the transaction, so row-level security applies) and the verified
 * company id, and filters every query by `org_id = $1` as well (defence in
 * depth, checked by scripts/check-query-scope.mjs).
 *
 * Stock on hand is never stored: it is the sum of the product's movements.
 */

/** A problem with the caller's input: the tool returns it as a readable error. */
export class ToolInputError extends Error {}

export const MOVEMENT_REASONS = ["receipt", "sale", "adjustment"] as const;
export type MovementReason = (typeof MOVEMENT_REASONS)[number];

export type StockStatus = "out" | "low" | "ok";

export interface StockItem {
  sku: string;
  name: string;
  unit: string;
  supplier: string | null;
  on_hand: number;
  reorder_level: number;
  reorder_qty: number;
  unit_cost: number;
  stock_value: number;
  status: StockStatus;
}

export function stockStatus(onHand: number, reorderLevel: number): StockStatus {
  if (onHand <= 0) return "out";
  if (onHand <= reorderLevel) return "low";
  return "ok";
}

/** Escapes % and _ so a search for "50%" is a plain search, not a pattern. */
function likeParam(text: string | undefined): string | null {
  return text ? `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
}

const CURSOR = /^[0-9]{1,18}$/;

interface StockRow {
  product_id: string;
  sku: string;
  name: string;
  unit: string;
  supplier: string | null;
  on_hand: number;
  reorder_level: number;
  reorder_qty: number;
  unit_cost: number;
}

function toItem(r: StockRow): StockItem {
  return {
    sku: r.sku,
    name: r.name,
    unit: r.unit,
    supplier: r.supplier,
    on_hand: r.on_hand,
    reorder_level: r.reorder_level,
    reorder_qty: r.reorder_qty,
    unit_cost: r.unit_cost,
    stock_value: Math.round(r.on_hand * r.unit_cost * 100) / 100,
    status: stockStatus(r.on_hand, r.reorder_level),
  };
}

/** The products with stock on hand, a page at a time, by product id. */
export async function listStock(
  db: Client,
  orgId: string,
  opts: { search?: string; lowOnly?: boolean; limit: number; cursor?: string },
): Promise<{ items: StockItem[]; nextCursor?: string }> {
  if (opts.cursor !== undefined && !CURSOR.test(opts.cursor)) throw new ToolInputError("That cursor is not valid. Call list_stock again without a cursor.");
  const { rows } = await db.query<StockRow>(
    `select * from (
       select p.product_id::text as product_id, p.sku, p.name, p.unit, s.name as supplier,
              p.reorder_level, p.reorder_qty, p.unit_cost::float8 as unit_cost,
              coalesce((select sum(m.quantity) from stock_movements m
                         where m.org_id = $1 and m.product_id = p.product_id), 0)::int as on_hand
         from products p
         left join suppliers s on s.org_id = $1 and s.supplier_id = p.supplier_id
        where p.org_id = $1 and p.product_id > $2::bigint
          and ($3::text is null or p.name ilike $3 or p.sku ilike $3)
     ) x
     where not $4::boolean or x.on_hand <= x.reorder_level
     order by x.product_id::bigint
     limit $5`,
    [orgId, opts.cursor ?? "0", likeParam(opts.search), opts.lowOnly ?? false, opts.limit + 1],
  );
  const more = rows.length > opts.limit;
  const page = rows.slice(0, opts.limit);
  return { items: page.map(toItem), ...(more ? { nextCursor: page[page.length - 1].product_id } : {}) };
}

/** One product by SKU, with its stock, or a readable error. */
export async function productBySku(db: Client, orgId: string, sku: string): Promise<StockItem & { product_id: string }> {
  const { rows } = await db.query<StockRow>(
    `select p.product_id::text as product_id, p.sku, p.name, p.unit, s.name as supplier,
            p.reorder_level, p.reorder_qty, p.unit_cost::float8 as unit_cost,
            coalesce((select sum(m.quantity) from stock_movements m
                       where m.org_id = $1 and m.product_id = p.product_id), 0)::int as on_hand
       from products p
       left join suppliers s on s.org_id = $1 and s.supplier_id = p.supplier_id
      where p.org_id = $1 and lower(p.sku) = lower($2)`,
    [orgId, sku],
  );
  if (!rows[0]) throw new ToolInputError(`No product with SKU "${sku}". Use list_stock to see the SKUs.`);
  return { ...toItem(rows[0]), product_id: rows[0].product_id };
}

async function supplierId(db: Client, orgId: string, name: string): Promise<string> {
  const { rows } = await db.query<{ supplier_id: string }>(
    `select supplier_id::text as supplier_id from suppliers where org_id = $1 and lower(name) = lower($2)`,
    [orgId, name],
  );
  if (!rows[0]) throw new ToolInputError(`No supplier named "${name}". Use list_suppliers to see the names, or add_supplier first.`);
  return rows[0].supplier_id;
}

export interface NewProduct {
  sku: string;
  name: string;
  unit: string;
  unit_cost: number;
  reorder_level: number;
  reorder_qty: number;
  supplier?: string;
}

export async function addProduct(db: Client, orgId: string, p: NewProduct): Promise<StockItem> {
  const sid = p.supplier ? await supplierId(db, orgId, p.supplier) : null;
  const { rowCount } = await db.query(
    `insert into products (org_id, sku, name, unit, unit_cost, reorder_level, reorder_qty, supplier_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8::bigint)
     on conflict (org_id, sku) do nothing`,
    [orgId, p.sku, p.name, p.unit, p.unit_cost, p.reorder_level, p.reorder_qty, sid],
  );
  if (rowCount === 0) throw new ToolInputError(`A product with SKU "${p.sku}" already exists. Pick another SKU.`);
  return productBySku(db, orgId, p.sku);
}

export interface Supplier {
  name: string;
  email: string | null;
  phone: string | null;
  lead_time_days: number;
  products: number;
}

export async function listSuppliers(db: Client, orgId: string): Promise<Supplier[]> {
  const { rows } = await db.query<Supplier>(
    `select s.name, s.email, s.phone, s.lead_time_days,
            (select count(*) from products p where p.org_id = $1 and p.supplier_id = s.supplier_id)::int as products
       from suppliers s
      where s.org_id = $1
      order by s.name
      limit 100`,
    [orgId],
  );
  return rows;
}

export async function addSupplier(
  db: Client,
  orgId: string,
  s: { name: string; email?: string; phone?: string; lead_time_days: number },
): Promise<Supplier> {
  const { rowCount } = await db.query(
    `insert into suppliers (org_id, name, email, phone, lead_time_days) values ($1, $2, $3, $4, $5)
     on conflict (org_id, name) do nothing`,
    [orgId, s.name, s.email ?? null, s.phone ?? null, s.lead_time_days],
  );
  if (rowCount === 0) throw new ToolInputError(`A supplier named "${s.name}" already exists.`);
  return { name: s.name, email: s.email ?? null, phone: s.phone ?? null, lead_time_days: s.lead_time_days, products: 0 };
}

/**
 * Locks one product row for the rest of the transaction and returns its stock.
 * Two people selling the last unit at the same moment then queue up here, so
 * the second one sees the first one's sale.
 */
async function lockedOnHand(db: Client, orgId: string, productId: string): Promise<number> {
  await db.query(`select product_id from products where org_id = $1 and product_id = $2::bigint for update`, [orgId, productId]);
  const { rows } = await db.query<{ on_hand: number }>(
    `select coalesce(sum(quantity), 0)::int as on_hand from stock_movements where org_id = $1 and product_id = $2::bigint`,
    [orgId, productId],
  );
  return rows[0].on_hand;
}

/**
 * Records one stock change. Staff record receipts and sales; quantities are
 * given as positive numbers and a sale is stored as a negative movement. An
 * adjustment (manager only, checked by the tool) may be either sign.
 */
export async function recordMovement(
  db: Client,
  orgId: string,
  userId: string,
  m: { sku: string; reason: MovementReason; quantity: number; note?: string },
): Promise<{ sku: string; name: string; change: number; on_hand: number; status: StockStatus }> {
  const product = await productBySku(db, orgId, m.sku);
  const before = await lockedOnHand(db, orgId, product.product_id);
  const change = m.reason === "sale" ? -Math.abs(m.quantity) : m.reason === "receipt" ? Math.abs(m.quantity) : m.quantity;
  if (change === 0) throw new ToolInputError("The quantity must not be 0.");
  if (before + change < 0) {
    throw new ToolInputError(
      `Only ${before} ${product.unit} of ${product.name} are in stock, so ${Math.abs(change)} can't be taken out. Check the count, or record a stock count first.`,
    );
  }
  await db.query(
    `insert into stock_movements (org_id, product_id, quantity, reason, note, created_by)
     values ($1, $2::bigint, $3, $4, $5, $6)`,
    [orgId, product.product_id, change, m.reason, m.note ?? null, userId],
  );
  const after = before + change;
  return { sku: product.sku, name: product.name, change, on_hand: after, status: stockStatus(after, product.reorder_level) };
}

/**
 * A stock count: sets on hand to what was counted by adding the difference as
 * a "count" movement. `ref` names where the count came from (an import row),
 * so a repeated count with the same ref adds nothing.
 */
export async function applyCount(db: Client, orgId: string, userId: string, sku: string, counted: number, ref: string): Promise<number> {
  const product = await productBySku(db, orgId, sku);
  const before = await lockedOnHand(db, orgId, product.product_id);
  const delta = counted - before;
  if (delta !== 0) {
    await db.query(
      `insert into stock_movements (org_id, product_id, quantity, reason, ref, created_by)
       values ($1, $2::bigint, $3, 'count', $4, $5)
       on conflict (org_id, ref, product_id) do nothing`,
      [orgId, product.product_id, delta, ref, userId],
    );
  }
  return delta;
}

export interface Movement {
  movement_id: string;
  at: string;
  sku: string;
  name: string;
  reason: "receipt" | "sale" | "adjustment" | "count";
  change: number;
  ref: string | null;
  note: string | null;
}

/**
 * The stock history: every movement in or out, newest first, a page at a
 * time. Optionally for one product only. Movements are never edited or
 * deleted, so this is the full audit trail behind each stock balance.
 */
export async function listMovements(
  db: Client,
  orgId: string,
  opts: { sku?: string; reason?: Movement["reason"]; limit: number; cursor?: string },
): Promise<{ items: Movement[]; nextCursor?: string }> {
  if (opts.cursor !== undefined && !CURSOR.test(opts.cursor)) throw new ToolInputError("That cursor is not valid. Call list_stock_movements again without a cursor.");
  // A wrong SKU gets the same readable error as everywhere else.
  const productId = opts.sku ? (await productBySku(db, orgId, opts.sku)).product_id : null;
  const { rows } = await db.query<Movement>(
    `select m.movement_id::text as movement_id, to_char(m.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at,
            p.sku, p.name, m.reason, m.quantity as change, m.ref, m.note
       from stock_movements m
       join products p on p.org_id = $1 and p.product_id = m.product_id
      where m.org_id = $1
        and ($2::bigint is null or m.product_id = $2::bigint)
        and ($3::text is null or m.reason = $3)
        and ($4::bigint is null or m.movement_id < $4::bigint)
      order by m.movement_id desc
      limit $5`,
    [orgId, productId, opts.reason ?? null, opts.cursor ?? null, opts.limit + 1],
  );
  const more = rows.length > opts.limit;
  const page = rows.slice(0, opts.limit);
  return { items: page, ...(more ? { nextCursor: page[page.length - 1].movement_id } : {}) };
}

export interface InventoryKpis {
  products: number;
  stock_value: number;
  low_stock: number;
  out_of_stock: number;
  pending_approval: number;
  awaiting_delivery: number;
  overdue_deliveries: number;
  attention: { sku: string; name: string; on_hand: number; reorder_level: number; status: StockStatus }[];
}

/** The numbers on the KPI dashboard, in one round trip. */
export async function inventoryKpis(db: Client, orgId: string): Promise<InventoryKpis> {
  const { rows } = await db.query<{ sku: string; name: string; on_hand: number; reorder_level: number; unit_cost: number }>(
    `select p.sku, p.name, p.reorder_level, p.unit_cost::float8 as unit_cost,
            coalesce((select sum(m.quantity) from stock_movements m
                       where m.org_id = $1 and m.product_id = p.product_id), 0)::int as on_hand
       from products p
      where p.org_id = $1
      order by p.product_id
      limit 5000`,
    [orgId],
  );
  const { rows: po } = await db.query<{ pending: number; approved: number; overdue: number }>(
    `select count(*) filter (where o.status = 'pending_approval')::int as pending,
            count(*) filter (where o.status = 'approved')::int as approved,
            count(*) filter (where o.status = 'approved' and o.reminders_sent > 0)::int as overdue
       from purchase_orders o
      where o.org_id = $1`,
    [orgId],
  );
  const items = rows.map((r) => ({ ...r, status: stockStatus(r.on_hand, r.reorder_level) }));
  const attention = items
    .filter((i) => i.status !== "ok")
    .sort((a, b) => a.on_hand - a.reorder_level - (b.on_hand - b.reorder_level))
    .slice(0, 5)
    .map(({ sku, name, on_hand, reorder_level, status }) => ({ sku, name, on_hand, reorder_level, status }));
  return {
    products: items.length,
    stock_value: Math.round(items.reduce((sum, i) => sum + Math.max(0, i.on_hand) * i.unit_cost, 0) * 100) / 100,
    low_stock: items.filter((i) => i.status === "low").length,
    out_of_stock: items.filter((i) => i.status === "out").length,
    pending_approval: po[0].pending,
    awaiting_delivery: po[0].approved,
    overdue_deliveries: po[0].overdue,
    attention,
  };
}

export interface ReorderLine {
  sku: string;
  name: string;
  on_hand: number;
  reorder_level: number;
  suggested_qty: number;
  unit_cost: number;
}

export interface ReorderChoices {
  suppliers: { name: string; lead_time_days: number; lines: ReorderLine[] }[];
  /** Products with no supplier set, which can't go on a purchase order yet. */
  unassigned: ReorderLine[];
  all_products: { sku: string; name: string; supplier: string | null; unit_cost: number }[];
}

export const FORM_PRODUCT_LIMIT = 200;

/**
 * What the reorder form shows: every low or out-of-stock product, grouped by
 * its supplier, with the product's reorder quantity as the suggestion (topped
 * up so the order brings stock back above the reorder level).
 */
export async function reorderChoices(db: Client, orgId: string): Promise<ReorderChoices> {
  const { rows } = await db.query<StockRow & { lead_time_days: number | null }>(
    `select p.product_id::text as product_id, p.sku, p.name, p.unit, s.name as supplier, s.lead_time_days,
            p.reorder_level, p.reorder_qty, p.unit_cost::float8 as unit_cost,
            coalesce((select sum(m.quantity) from stock_movements m
                       where m.org_id = $1 and m.product_id = p.product_id), 0)::int as on_hand
       from products p
       left join suppliers s on s.org_id = $1 and s.supplier_id = p.supplier_id
      where p.org_id = $1
      order by s.name nulls last, p.name
      limit ${FORM_PRODUCT_LIMIT}`,
    [orgId],
  );
  const bySupplier = new Map<string, { name: string; lead_time_days: number; lines: ReorderLine[] }>();
  const unassigned: ReorderLine[] = [];
  for (const r of rows) {
    if (stockStatus(r.on_hand, r.reorder_level) === "ok") continue;
    const shortfall = r.reorder_level - r.on_hand + 1;
    const line: ReorderLine = {
      sku: r.sku,
      name: r.name,
      on_hand: r.on_hand,
      reorder_level: r.reorder_level,
      suggested_qty: Math.max(r.reorder_qty, shortfall),
      unit_cost: r.unit_cost,
    };
    if (!r.supplier) {
      unassigned.push(line);
      continue;
    }
    const group = bySupplier.get(r.supplier) ?? { name: r.supplier, lead_time_days: r.lead_time_days ?? 0, lines: [] };
    group.lines.push(line);
    bySupplier.set(r.supplier, group);
  }
  return {
    suppliers: [...bySupplier.values()],
    unassigned,
    all_products: rows.map((r) => ({ sku: r.sku, name: r.name, supplier: r.supplier, unit_cost: r.unit_cost })),
  };
}
