-- 0004: third normal form (3NF), the design the server actually uses.
-- Rule: no column depends on another non-key column.
-- Broken by: orders_2nf. customer_name and customer_city depend on
-- customer_email, which is not the order's key. That is why Al-Noor Pharmacy
-- could be in Lahore on one order and Karachi on another.
-- Fix: customers get their own table; an order only points at its customer.
-- Categories also get their own table, so a category is spelled once and can
-- be renamed in one place ("Cold chain" never drifts to "Cold-chain").
--
-- Every row is owned by a company (org_id, the tenant from step 4), and the
-- company is part of every primary key and every foreign key, so no row can
-- point at another company's row (book lesson 19.7).
--
-- The copy on purpose: order_items.unit_price repeats the product's price.
-- That breaks 3NF on purpose, because the price on an old invoice must not
-- change when the catalog price changes.

create table customers (
  org_id      text   not null,
  customer_id bigint generated always as identity,
  name        text   not null check (length(name) between 1 and 200),
  email       text   not null check (email like '%_@_%'),
  city        text   not null check (length(city) between 1 and 100),
  primary key (org_id, customer_id),
  unique (org_id, email)
);

create table categories (
  org_id      text   not null,
  category_id bigint generated always as identity,
  name        text   not null check (length(name) between 1 and 100),
  primary key (org_id, category_id),
  unique (org_id, name)
);

create table products (
  org_id      text          not null,
  product_id  bigint generated always as identity,
  category_id bigint        not null,
  name        text          not null check (length(name) between 1 and 200),
  description text,
  list_price  numeric(10,2) not null check (list_price >= 0),
  primary key (org_id, product_id),
  unique (org_id, name),
  foreign key (org_id, category_id) references categories (org_id, category_id)
);

create table orders (
  org_id      text   not null,
  order_id    bigint generated always as identity,
  order_ref   text   not null check (length(order_ref) between 1 and 50),
  customer_id bigint not null,
  order_date  date   not null,
  primary key (org_id, order_id),
  unique (org_id, order_ref),
  foreign key (org_id, customer_id) references customers (org_id, customer_id)
);

create table order_items (
  org_id     text          not null,
  order_id   bigint        not null,
  product_id bigint        not null,
  quantity   integer       not null check (quantity > 0),
  unit_price numeric(10,2) not null check (unit_price >= 0),
  primary key (org_id, order_id, product_id),
  foreign key (org_id, order_id) references orders (org_id, order_id) on delete cascade,
  foreign key (org_id, product_id) references products (org_id, product_id)
);

-- Indexes for the joins and filters the tools use.
create index orders_customer_idx    on orders (org_id, customer_id);
create index orders_date_idx        on orders (org_id, order_date);
create index order_items_product_idx on order_items (org_id, product_id);
