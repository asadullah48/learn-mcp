import type { Client } from "pg";
import { writeOrderEvents } from "./events";

/**
 * The fixed, reviewed SQL behind the sales tools. The model picks a question
 * NAME from an enum; it never sends SQL. Every query is scoped to one company
 * with `org_id = $1`, and $1 always comes from the verified identity.
 */

export const QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "orders_per_month",
  "slow_movers",
  "repeat_customers",
  "price_changes",
] as const;
export type Question = (typeof QUESTIONS)[number];

/** One line per question, for the tool description and the text summary. */
export const QUESTION_HELP: Record<Question, string> = {
  monthly_revenue: "revenue and order count per month",
  top_products: "products with the most revenue",
  best_customers: "customers with the most revenue",
  revenue_by_category: "revenue per product category",
  revenue_by_city: "revenue per customer city",
  average_order_value: "number of orders, total revenue and average order value",
  orders_per_month: "number of orders per month",
  slow_movers: "products with the fewest units sold (including never sold)",
  repeat_customers: "customers with two or more orders",
  price_changes: "products that were sold at more than one price",
};

// Every question starts from the same company-scoped order lines.
// $1 = company, $2 = from date or null, $3 = to date or null, $4 = row limit.
const LINES = `
with p as (select $2::date as from_date, $3::date as to_date, $4::int as lim),
lines as (
  select o.order_id, o.order_date, o.customer_id, i.product_id, i.quantity, i.unit_price,
         i.quantity * i.unit_price as amount
  from orders o
  join order_items i on i.org_id = o.org_id and i.order_id = o.order_id
  cross join p
  where o.org_id = $1
    and (p.from_date is null or o.order_date >= p.from_date)
    and (p.to_date is null or o.order_date <= p.to_date)
)`;

const SQL: Record<Question, string> = {
  monthly_revenue: `${LINES}
select to_char(date_trunc('month', order_date), 'YYYY-MM') as month,
       count(distinct order_id)::int as orders, sum(amount)::float8 as revenue
from lines group by 1 order by 1`,

  top_products: `${LINES}
select pr.name as product, cat.name as category,
       sum(l.quantity)::int as units, sum(l.amount)::float8 as revenue
from lines l
join products pr on pr.org_id = $1 and pr.product_id = l.product_id
join categories cat on cat.org_id = $1 and cat.category_id = pr.category_id
group by pr.name, cat.name order by revenue desc, product limit (select lim from p)`,

  best_customers: `${LINES}
select c.name as customer, c.city, count(distinct l.order_id)::int as orders,
       sum(l.amount)::float8 as revenue
from lines l
join customers c on c.org_id = $1 and c.customer_id = l.customer_id
group by c.name, c.city order by revenue desc, customer limit (select lim from p)`,

  revenue_by_category: `${LINES}
select cat.name as category, sum(l.quantity)::int as units, sum(l.amount)::float8 as revenue
from lines l
join products pr on pr.org_id = $1 and pr.product_id = l.product_id
join categories cat on cat.org_id = $1 and cat.category_id = pr.category_id
group by cat.name order by revenue desc, category`,

  revenue_by_city: `${LINES}
select c.city, count(distinct l.order_id)::int as orders, sum(l.amount)::float8 as revenue
from lines l
join customers c on c.org_id = $1 and c.customer_id = l.customer_id
group by c.city order by revenue desc, c.city`,

  average_order_value: `${LINES}
select count(distinct order_id)::int as orders,
       coalesce(sum(amount), 0)::float8 as revenue,
       round(coalesce(sum(amount) / nullif(count(distinct order_id), 0), 0), 2)::float8 as average_order_value
from lines`,

  orders_per_month: `${LINES}
select to_char(date_trunc('month', order_date), 'YYYY-MM') as month,
       count(distinct order_id)::int as orders
from lines group by 1 order by 1`,

  slow_movers: `${LINES}
select pr.name as product, coalesce(sum(l.quantity), 0)::int as units
from products pr
left join lines l on l.product_id = pr.product_id
where pr.org_id = $1
group by pr.name order by units, product limit (select lim from p)`,

  repeat_customers: `${LINES}
select c.name as customer, count(distinct l.order_id)::int as orders,
       min(l.order_date)::text as first_order, max(l.order_date)::text as last_order
from lines l
join customers c on c.org_id = $1 and c.customer_id = l.customer_id
group by c.name having count(distinct l.order_id) >= 2
order by orders desc, customer limit (select lim from p)`,

  price_changes: `${LINES}
select pr.name as product, pr.list_price::float8 as current_list_price,
       min(l.unit_price)::float8 as lowest_sold_at, max(l.unit_price)::float8 as highest_sold_at
from lines l
join products pr on pr.org_id = $1 and pr.product_id = l.product_id
group by pr.name, pr.list_price having count(distinct l.unit_price) > 1
order by product limit (select lim from p)`,
};

export interface QuestionOptions {
  from?: string;
  to?: string;
  limit: number;
}

export async function answerQuestion(
  db: Client,
  orgId: string,
  question: Question,
  opts: QuestionOptions,
): Promise<Record<string, unknown>[]> {
  const { rows } = await db.query(SQL[question], [orgId, opts.from ?? null, opts.to ?? null, opts.limit]);
  return rows;
}

// ---------------------------------------------------------------------------
// describe_schema
// ---------------------------------------------------------------------------

export const BUSINESS_TABLES = ["customers", "categories", "products", "orders", "order_items"];

export interface TableInfo {
  table: string;
  columns: { name: string; type: string; nullable: boolean }[];
  constraints: { name: string; kind: string; definition: string }[];
}

export async function describeSchema(db: Client): Promise<TableInfo[]> {
  const cols = await db.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(
    `select table_name, column_name, data_type, is_nullable
       from information_schema.columns
      where table_schema = 'public' and table_name = any($1)
      order by table_name, ordinal_position`,
    [BUSINESS_TABLES],
  );
  const cons = await db.query<{ table_name: string; name: string; contype: string; definition: string }>(
    `select cl.relname as table_name, co.conname as name, co.contype, pg_get_constraintdef(co.oid) as definition
       from pg_constraint co
       join pg_class cl on cl.oid = co.conrelid
       join pg_namespace n on n.oid = cl.relnamespace
      where n.nspname = 'public' and cl.relname = any($1)
        -- Postgres 18 also stores each NOT NULL as a constraint (contype 'n').
        -- The columns list already shows nullable, so skip them here.
        and co.contype <> 'n'
      order by cl.relname, co.contype, co.conname`,
    [BUSINESS_TABLES],
  );
  const kinds: Record<string, string> = { p: "primary key", f: "foreign key", u: "unique", c: "check" };
  return BUSINESS_TABLES.map((table) => ({
    table,
    columns: cols.rows
      .filter((c) => c.table_name === table)
      .map((c) => ({ name: c.column_name, type: c.data_type, nullable: c.is_nullable === "YES" })),
    constraints: cons.rows
      .filter((c) => c.table_name === table)
      .map((c) => ({ name: c.name, kind: kinds[c.contype] ?? c.contype, definition: c.definition })),
  }));
}

// ---------------------------------------------------------------------------
// compare_designs: the same question on the flat sheet and on 3NF
// ---------------------------------------------------------------------------

export const COMPARISONS = ["revenue_by_city", "customer_count", "units_sold"] as const;
export type Comparison = (typeof COMPARISONS)[number];

// Rows whose cells hold several products ("A; B") can't be summed in the
// flat sheet. We count them separately so the answer is honest about it.
const MULTI = `product_name like '%;%'`;

const FLAT_SQL: Record<Comparison, string> = {
  revenue_by_city: `
select customer_city as city, count(distinct order_ref)::int as orders,
       sum(unit_price::numeric * quantity::int)::float8 as revenue
from staging.flat_sales where org_id = $1 and not ${MULTI}
group by customer_city order by revenue desc, city`,
  customer_count: `
select count(distinct customer_email)::int as distinct_emails,
       count(distinct (customer_name, customer_city))::int as distinct_name_city_pairs
from staging.flat_sales where org_id = $1`,
  units_sold: `
select coalesce(sum(quantity::int), 0)::int as units
from staging.flat_sales where org_id = $1 and not ${MULTI}`,
};

const NORMAL_SQL: Record<Comparison, string> = {
  revenue_by_city: SQL.revenue_by_city,
  customer_count: `select count(*)::int as customers from customers where org_id = $1`,
  units_sold: `select coalesce(sum(quantity), 0)::int as units from order_items where org_id = $1`,
};

export interface ComparisonResult {
  flat: Record<string, unknown>[];
  normalized: Record<string, unknown>[];
  anomalies: string[];
}

export async function compareDesigns(db: Client, orgId: string, comparison: Comparison): Promise<ComparisonResult> {
  const flat = (await db.query(FLAT_SQL[comparison], [orgId])).rows;
  const normalizedParams = comparison === "revenue_by_city" ? [orgId, null, null, 100] : [orgId];
  const normalized = (await db.query(NORMAL_SQL[comparison], normalizedParams)).rows;

  const anomalies: string[] = [];
  const cities = await db.query<{ customer_name: string; cities: string[] }>(
    `select customer_name, array_agg(distinct customer_city order by customer_city) as cities
       from staging.flat_sales where org_id = $1
      group by customer_name having count(distinct customer_city) > 1 order by customer_name`,
    [orgId],
  );
  for (const r of cities.rows) {
    anomalies.push(
      `Update anomaly: ${r.customer_name} has ${r.cities.length} cities in the spreadsheet (${r.cities.join(", ")}). The normalized design stores the city once.`,
    );
  }
  const multi = await db.query<{ n: number }>(
    `select count(*)::int as n from staging.flat_sales where org_id = $1 and ${MULTI}`,
    [orgId],
  );
  if (multi.rows[0].n > 0) {
    anomalies.push(
      `1NF violation: ${multi.rows[0].n} spreadsheet rows hold several products in one cell, so their quantities and prices can't be added up and are left out of the flat answer.`,
    );
  }
  return { flat, normalized, anomalies };
}

// ---------------------------------------------------------------------------
// Step 6: list_orders (filters + cursor pagination)
// ---------------------------------------------------------------------------

export interface OrderFilters {
  from?: string;
  to?: string;
  customer?: string;
  product?: string;
  limit: number;
  cursor?: string;
}

export interface OrderRow {
  order_id: number;
  order_ref: string;
  order_date: string;
  customer: string;
  city: string;
  lines: number;
  total: number;
}

/** Thrown for input the model can fix; the tool turns it into a clear error. */
export class ToolInputError extends Error {}

// A cursor is the (date, id) of the last order on the previous page, so the
// next page starts right after it even if new orders arrive meanwhile.
export function encodeCursor(row: Pick<OrderRow, "order_date" | "order_id">): string {
  return btoa(JSON.stringify([row.order_date, row.order_id])).replace(/=+$/, "");
}

export function decodeCursor(cursor: string): { date: string; id: number } {
  try {
    const [date, id] = JSON.parse(atob(cursor)) as unknown[];
    if (typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isSafeInteger(id)) {
      return { date, id: id as number };
    }
  } catch {
    // fall through to the clear error below
  }
  throw new ToolInputError("That cursor is not valid. Use the nextCursor from the previous list_orders call, or leave it out to start again.");
}

/** Makes user text safe inside ILIKE: % and _ are matched literally. */
function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export async function listOrders(
  db: Client,
  orgId: string,
  f: OrderFilters,
): Promise<{ orders: OrderRow[]; nextCursor?: string }> {
  const after = f.cursor ? decodeCursor(f.cursor) : undefined;
  const { rows } = await db.query<OrderRow>(
    `select o.order_id::int as order_id, o.order_ref, o.order_date::text as order_date,
            c.name as customer, c.city,
            count(i.product_id)::int as lines,
            coalesce(sum(i.quantity * i.unit_price), 0)::float8 as total
       from orders o
       join customers c on c.org_id = o.org_id and c.customer_id = o.customer_id
       left join order_items i on i.org_id = o.org_id and i.order_id = o.order_id
      where o.org_id = $1
        and ($2::date is null or o.order_date >= $2::date)
        and ($3::date is null or o.order_date <= $3::date)
        and ($4::text is null or c.name ilike $4::text)
        and ($5::text is null or exists (
              select 1 from order_items i2
                join products p on p.org_id = i2.org_id and p.product_id = i2.product_id
               where i2.org_id = o.org_id and i2.order_id = o.order_id and p.name ilike $5::text))
        and ($6::date is null or (o.order_date, o.order_id) < ($6::date, $7::bigint))
      group by o.order_id, o.order_ref, o.order_date, c.name, c.city
      order by o.order_date desc, o.order_id desc
      limit $8`,
    [
      orgId,
      f.from ?? null,
      f.to ?? null,
      f.customer ? likePattern(f.customer) : null,
      f.product ? likePattern(f.product) : null,
      after?.date ?? null,
      after?.id ?? null,
      f.limit + 1, // one extra row tells us whether another page exists
    ],
  );
  const page = rows.slice(0, f.limit);
  const nextCursor = rows.length > f.limit ? encodeCursor(page[page.length - 1]) : undefined;
  return { orders: page, nextCursor };
}

// ---------------------------------------------------------------------------
// Step 6: get_sales_summary reuses the answer_business_question queries
// ---------------------------------------------------------------------------

export const SUMMARY_GROUPS = ["month", "product", "customer"] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];
const SUMMARY_QUESTION: Record<SummaryGroup, Question> = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "best_customers",
};

export async function salesSummary(
  db: Client,
  orgId: string,
  groupBy: SummaryGroup,
  range: { from?: string; to?: string },
): Promise<Record<string, unknown>[]> {
  // At most 50 groups keeps the answer small enough for the model's context.
  return answerQuestion(db, orgId, SUMMARY_QUESTION[groupBy], { ...range, limit: 50 });
}

// ---------------------------------------------------------------------------
// Step 9: the choices the OrderForm widget offers (open_order_form)
// ---------------------------------------------------------------------------

export interface FormChoices {
  customers: Array<{ name: string; city: string }>;
  products: Array<{ name: string; list_price: number }>;
  truncated: boolean;
}

/** At most this many customers and products, to keep the tool result small. */
export const FORM_CHOICE_LIMIT = 100;

/** The company's customers and products, by name, for the order form. */
export async function formChoices(db: Client, orgId: string): Promise<FormChoices> {
  const customers = await db.query<{ name: string; city: string }>(
    `select name, city from customers where org_id = $1 order by name, city limit ${FORM_CHOICE_LIMIT + 1}`,
    [orgId],
  );
  const products = await db.query<{ name: string; list_price: number }>(
    `select name, list_price::float8 as list_price from products where org_id = $1 order by name limit ${FORM_CHOICE_LIMIT + 1}`,
    [orgId],
  );
  return {
    customers: customers.rows.slice(0, FORM_CHOICE_LIMIT),
    products: products.rows.slice(0, FORM_CHOICE_LIMIT),
    truncated: customers.rows.length > FORM_CHOICE_LIMIT || products.rows.length > FORM_CHOICE_LIMIT,
  };
}

// ---------------------------------------------------------------------------
// Step 6: create_order, one transaction (forTenant opened it)
// ---------------------------------------------------------------------------

export interface NewOrder {
  customerName: string;
  customerCity?: string;
  orderDate?: string;
  items: { product: string; quantity: number }[];
  /** Step 12: a fixed reference (imports use IMP-<import>-<row>); default a random WEB-... one. */
  orderRef?: string;
}

/**
 * Step 15: unless options.events is false, the order's events (order.created,
 * and sales.threshold_reached when it reaches the month's target) are written
 * to the outbox in THIS transaction, so they commit or roll back with the
 * order. Bulk imports of past orders pass events: false (history, not news).
 */
export async function createOrder(db: Client, orgId: string, order: NewOrder, options: { events?: boolean } = {}) {
  // Same message whether the customer doesn't exist or belongs to another
  // company (row-level security hides it either way), so nothing leaks.
  // Find the customer by the name the tools show (no tool shows emails), and
  // by city when two customers share a name.
  const customer = await db.query<{ customer_id: string; name: string; city: string }>(
    `select customer_id, name, city from customers
      where org_id = $1 and lower(name) = lower($2) and ($3::text is null or lower(city) = lower($3))
      order by city`,
    [orgId, order.customerName, order.customerCity ?? null],
  );
  if (customer.rowCount === 0) {
    const where = order.customerCity ? ` in ${order.customerCity}` : "";
    throw new ToolInputError(
      `No customer named "${order.customerName}"${where} was found. Use the name exactly as list_orders or get_sales_summary shows it, or ask the user which customer they mean.`,
    );
  }
  if (customer.rows.length > 1) {
    const cities = customer.rows.map((c) => c.city).join(", ");
    throw new ToolInputError(`More than one customer is named "${order.customerName}" (cities: ${cities}). Call create_order again with city set.`);
  }

  const names = order.items.map((i) => i.product);
  const products = await db.query<{ product_id: string; name: string; list_price: string }>(
    `select product_id, name, list_price from products where org_id = $1 and name = any($2::text[])`,
    [orgId, names],
  );
  const byName = new Map(products.rows.map((p) => [p.name, p]));
  const missing = names.filter((n) => !byName.has(n));
  if (missing.length) {
    throw new ToolInputError(`No product named ${missing.map((m) => `"${m}"`).join(", ")} was found. Use the exact product name; find it with answer_business_question (top_products or slow_movers).`);
  }

  const orderRef = order.orderRef ?? `WEB-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const inserted = await db.query<{ order_id: string; order_date: string }>(
    `insert into orders (org_id, order_ref, customer_id, order_date)
     values ($1, $2, $3, coalesce($4::date, current_date))
     returning order_id, order_date::text as order_date`,
    [orgId, orderRef, customer.rows[0].customer_id, order.orderDate ?? null],
  );
  const orderId = inserted.rows[0].order_id;

  const lines = [];
  for (const item of order.items) {
    const p = byName.get(item.product)!;
    // unit_price copies TODAY's list price: the copy on purpose from step 5.
    await db.query(
      `insert into order_items (org_id, order_id, product_id, quantity, unit_price) values ($1, $2, $3, $4, $5)`,
      [orgId, orderId, p.product_id, item.quantity, p.list_price],
    );
    lines.push({ product: p.name, quantity: item.quantity, unit_price: Number(p.list_price), amount: item.quantity * Number(p.list_price) });
  }
  const saved = {
    order_ref: orderRef,
    order_date: inserted.rows[0].order_date,
    customer: customer.rows[0].name,
    lines,
    total: Math.round(lines.reduce((sum, l) => sum + l.amount, 0) * 100) / 100,
  };
  if (options.events !== false) await writeOrderEvents(db, orgId, saved);
  return saved;
}

export interface SalesKpiData {
  from: string | null;
  to: string | null;
  revenue: number;
  orders: number;
  average_order_value: number;
  active_customers: number;
  previous_revenue: number | null;
  revenue_change_pct: number | null;
  top_product: { name: string; revenue: number; units: number } | null;
  top_customer: { name: string; revenue: number } | null;
}

/** Step 19: headline KPI scorecard metrics and optional prior-period comparison. */
export async function salesKpis(
  db: Client,
  orgId: string,
  range: { from?: string; to?: string },
): Promise<SalesKpiData> {
  const from = range.from ?? null;
  const to = range.to ?? null;
  if (from && to && from > to) {
    throw new ToolInputError("The `from` date must be on or before the `to` date.");
  }

  const agg = await db.query<{
    orders: number;
    active_customers: number;
    revenue: number;
  }>(
    `select count(distinct o.order_id)::int as orders,
            count(distinct o.customer_id)::int as active_customers,
            coalesce(sum(i.quantity * i.unit_price), 0)::float8 as revenue
       from orders o
       left join order_items i on i.org_id = o.org_id and i.order_id = o.order_id
      where o.org_id = $1
        and ($2::date is null or o.order_date >= $2::date)
        and ($3::date is null or o.order_date <= $3::date)`,
    [orgId, from, to],
  );

  const topProd = await db.query<{ name: string; units: number; revenue: number }>(
    `select p.name,
            coalesce(sum(i.quantity), 0)::int as units,
            coalesce(sum(i.quantity * i.unit_price), 0)::float8 as revenue
       from order_items i
       join orders o on o.org_id = i.org_id and o.order_id = i.order_id
       join products p on p.org_id = i.org_id and p.product_id = i.product_id
      where i.org_id = $1
        and ($2::date is null or o.order_date >= $2::date)
        and ($3::date is null or o.order_date <= $3::date)
      group by p.product_id, p.name
      order by revenue desc, p.name asc
      limit 1`,
    [orgId, from, to],
  );

  const topCust = await db.query<{ name: string; revenue: number }>(
    `select c.name,
            coalesce(sum(i.quantity * i.unit_price), 0)::float8 as revenue
       from orders o
       join customers c on c.org_id = o.org_id and c.customer_id = o.customer_id
       left join order_items i on i.org_id = o.org_id and i.order_id = o.order_id
      where o.org_id = $1
        and ($2::date is null or o.order_date >= $2::date)
        and ($3::date is null or o.order_date <= $3::date)
      group by c.customer_id, c.name
      order by revenue desc, c.name asc
      limit 1`,
    [orgId, from, to],
  );

  let previous_revenue: number | null = null;
  let revenue_change_pct: number | null = null;
  const orders = agg.rows[0]?.orders ?? 0;
  const active_customers = agg.rows[0]?.active_customers ?? 0;
  const revenue = Math.round((agg.rows[0]?.revenue ?? 0) * 100) / 100;
  const average_order_value = orders > 0 ? Math.round((revenue / orders) * 100) / 100 : 0;

  if (from && to) {
    const prev = await db.query<{ revenue: number }>(
      `select coalesce(sum(i.quantity * i.unit_price), 0)::float8 as revenue
         from orders o
         left join order_items i on i.org_id = o.org_id and i.order_id = o.order_id
        where o.org_id = $1
          and o.order_date >= ($2::date - (($3::date - $2::date) + 1))
          and o.order_date < $2::date`,
      [orgId, from, to],
    );
    previous_revenue = Math.round((prev.rows[0]?.revenue ?? 0) * 100) / 100;
    if (previous_revenue > 0) {
      revenue_change_pct = Math.round(((revenue - previous_revenue) / previous_revenue) * 1000) / 10;
    }
  }

  return {
    from,
    to,
    revenue,
    orders,
    average_order_value,
    active_customers,
    previous_revenue,
    revenue_change_pct,
    top_product: topProd.rows[0] ? { ...topProd.rows[0], revenue: Math.round(topProd.rows[0].revenue * 100) / 100 } : null,
    top_customer: topCust.rows[0] ? { ...topCust.rows[0], revenue: Math.round(topCust.rows[0].revenue * 100) / 100 } : null,
  };
}
