-- 0003: second normal form (2NF).
-- Rule: in a table with a composite key, every other column depends on the
-- WHOLE key, not on part of it.
-- The 1NF key is (org_id, order_ref, product_name). But:
--   * order_date, customer_name, customer_email, customer_city depend only on
--     (org_id, order_ref): they are facts about the ORDER.
--   * product_description and category depend only on (org_id, product_name):
--     they are facts about the PRODUCT.
--   * only quantity and unit_price depend on the whole key: facts about the
--     LINE (this product on this order).
-- Fix: split into three tables, one per thing the facts describe.

create table staging.orders_2nf (
  org_id         text not null,
  order_ref      text not null,
  order_date     date not null,
  customer_name  text not null,
  customer_email text not null,
  customer_city  text not null,
  primary key (org_id, order_ref)
);

insert into staging.orders_2nf
select distinct on (org_id, order_ref)
       org_id, order_ref, order_date, customer_name, customer_email, customer_city
from staging.sales_1nf
order by org_id, order_ref;

-- list_price is the product's CURRENT catalog price: the price on its most
-- recent sale. Rows that came from a multi-product cell had no description,
-- so we take the description from any row that has one.
create table staging.products_2nf (
  org_id       text not null,
  product_name text not null,
  category     text not null,
  description  text,
  list_price   numeric(10,2) not null,
  primary key (org_id, product_name)
);

insert into staging.products_2nf
select distinct on (org_id, product_name)
       org_id, product_name, category,
       max(product_description) over (partition by org_id, product_name),
       unit_price
from staging.sales_1nf
order by org_id, product_name, order_date desc;

create table staging.order_lines_2nf (
  org_id       text not null,
  order_ref    text not null,
  product_name text not null,
  quantity     integer not null,
  unit_price   numeric(10,2) not null,
  primary key (org_id, order_ref, product_name),
  foreign key (org_id, order_ref) references staging.orders_2nf (org_id, order_ref),
  foreign key (org_id, product_name) references staging.products_2nf (org_id, product_name)
);

insert into staging.order_lines_2nf
select org_id, order_ref, product_name, quantity, unit_price
from staging.sales_1nf;
