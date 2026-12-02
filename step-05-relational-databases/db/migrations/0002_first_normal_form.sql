-- 0002: first normal form (1NF).
-- Rule: every cell holds one value, and there are no repeating groups.
-- Broken by: product_name, category, unit_price and quantity on the three
-- rows that list several products in one cell ("A; B; C").
-- Fix: split those cells so each row is one product on one order, and give
-- price and quantity real number types now that each cell holds one value.
-- The natural key of a 1NF order line is (org_id, order_ref, product_name).

create table staging.sales_1nf (
  org_id              text not null,
  order_ref           text not null,
  order_date          date not null,
  customer_name       text not null,
  customer_email      text not null,
  customer_city       text not null,
  product_name        text not null,
  product_description text,
  category            text not null,
  unit_price          numeric(10,2) not null,
  quantity            integer not null,
  primary key (org_id, order_ref, product_name)
);

-- unnest() with several arrays walks them side by side, so the 2nd product
-- lines up with the 2nd category, the 2nd price and the 2nd quantity.
insert into staging.sales_1nf
select f.org_id, f.order_ref, f.order_date, f.customer_name, f.customer_email,
       f.customer_city, trim(p.name), f.product_description, trim(p.cat),
       trim(p.price)::numeric(10,2), trim(p.qty)::integer
from staging.flat_sales f
cross join lateral unnest(
  string_to_array(f.product_name, ';'),
  string_to_array(f.category, ';'),
  string_to_array(f.unit_price, ';'),
  string_to_array(f.quantity, ';')
) as p(name, cat, price, qty);
