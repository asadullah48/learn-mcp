-- Read-only queries that show why the flat spreadsheet is a bad design.
-- Run them against your dev branch (Neon SQL editor, or psql) and predict
-- each answer before you run it. None of them changes any data.

-- 1. UPDATE anomaly: one customer, two cities. The city was typed on every
--    line, so a change (or typo) on one order made the sheet contradict itself.
select customer_email, array_agg(distinct customer_city) as cities,
       count(distinct customer_city) as how_many
from staging.flat_sales
where org_id = 'org_demo_stockroom'
group by customer_email
having count(distinct customer_city) > 1;

-- 2. UPDATE anomaly, the cost: to move Al-Noor Pharmacy to a new city you must
--    find and change every line they ever bought. Count them.
select count(*) as lines_to_change
from staging.flat_sales
where org_id = 'org_demo_stockroom' and customer_email = 'orders@alnoor.example';

-- 3. INSERT anomaly: a new customer who has not ordered yet has nowhere to
--    live. Every row of the sheet MUST have these columns filled in, and most
--    of them describe an order, not a customer:
select column_name
from information_schema.columns
where table_schema = 'staging' and table_name = 'flat_sales'
  and is_nullable = 'NO' and column_name not like 'customer%'
order by ordinal_position;
--    In the 3NF design a new customer is just one row in customers.

-- 4. DELETE anomaly: delete a customer's only order and you also lose the only
--    record of that customer (and maybe of a product). Customers whose whole
--    history is a single order:
select customer_name, min(order_ref) as only_order
from staging.flat_sales
where org_id = 'org_demo_stockroom'
group by customer_name
having count(distinct order_ref) = 1;

-- 5. The multi-product cells that break 1NF: you can't SUM a quantity like '12; 17'.
select order_ref, product_name, quantity
from staging.flat_sales
where org_id = 'org_demo_stockroom' and product_name like '%;%';
