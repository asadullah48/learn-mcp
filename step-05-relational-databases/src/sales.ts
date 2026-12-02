import type { Client } from "pg";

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
