-- 0005: move the demo company's data from the 2NF staging tables into the
-- 3NF tables. Each insert finds its foreign keys by natural key (email,
-- category name, product name, order ref), so the generated IDs line up.

insert into categories (org_id, name)
select distinct org_id, category from staging.products_2nf
order by 1, 2;

-- A customer's city is taken from their most recent order. This is where the
-- update anomaly gets resolved: one fact, one place.
insert into customers (org_id, name, email, city)
select distinct on (org_id, customer_email)
       org_id, customer_name, customer_email, customer_city
from staging.orders_2nf
order by org_id, customer_email, order_date desc;

insert into products (org_id, category_id, name, description, list_price)
select p.org_id, c.category_id, p.product_name, p.description, p.list_price
from staging.products_2nf p
join categories c on c.org_id = p.org_id and c.name = p.category
order by p.org_id, p.product_name;

insert into orders (org_id, order_ref, customer_id, order_date)
select o.org_id, o.order_ref, c.customer_id, o.order_date
from staging.orders_2nf o
join customers c on c.org_id = o.org_id and c.email = o.customer_email
order by o.org_id, o.order_date, o.order_ref;

insert into order_items (org_id, order_id, product_id, quantity, unit_price)
select l.org_id, o.order_id, p.product_id, l.quantity, l.unit_price
from staging.order_lines_2nf l
join orders   o on o.org_id = l.org_id and o.order_ref = l.order_ref
join products p on p.org_id = l.org_id and p.name = l.product_name;
