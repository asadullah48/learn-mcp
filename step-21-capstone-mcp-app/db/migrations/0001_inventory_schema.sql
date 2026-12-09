-- 0001: Stockroom Inventory's business data, normalized to 3NF.
--
-- Every business table carries org_id (the company, from the verified token),
-- and every key starts with it, so a foreign key can never point at another
-- company's row: (org_id, product_id) references (org_id, product_id).
--
-- Stock on hand is NOT stored. It is the sum of stock_movements for a product,
-- so it can never disagree with its own history (storing it would be a
-- derived value, and a transitive dependency that 3NF removes).

-- One row per company: small settings the tools read.
create table company_settings (
  org_id                 text primary key check (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  currency               text not null default 'PKR' check (currency ~ '^[A-Z]{3}$'),
  -- How many days after approval a delivery is due; one reminder per period after that.
  delivery_reminder_days int  not null default 3 check (delivery_reminder_days between 1 and 14),
  updated_at             timestamptz not null default now(),
  updated_by             text
);

create table suppliers (
  org_id         text   not null check (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  supplier_id    bigint generated always as identity,
  name           text   not null check (length(name) between 1 and 200),
  email          text   check (email is null or length(email) <= 254),
  phone          text   check (phone is null or length(phone) <= 40),
  lead_time_days int    not null default 7 check (lead_time_days between 0 and 365),
  created_at     timestamptz not null default now(),
  primary key (org_id, supplier_id),
  unique (org_id, name)
);

create table products (
  org_id        text    not null check (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  product_id    bigint  generated always as identity,
  sku           text    not null check (sku ~ '^[A-Za-z0-9._-]{1,40}$'),
  name          text    not null check (length(name) between 1 and 200),
  unit          text    not null default 'pcs' check (length(unit) between 1 and 20),
  unit_cost     numeric(12, 2) not null check (unit_cost >= 0),
  reorder_level int     not null default 0 check (reorder_level between 0 and 1000000),
  reorder_qty   int     not null default 1 check (reorder_qty between 1 and 1000000),
  supplier_id   bigint,
  created_at    timestamptz not null default now(),
  primary key (org_id, product_id),
  unique (org_id, sku),
  foreign key (org_id, supplier_id) references suppliers (org_id, supplier_id)
);

-- Every change to stock is one row: goods received, sold, adjusted or counted.
-- ref ties a movement to where it came from (a purchase order, an import row);
-- the unique key makes a repeated receipt or a re-delivered queue message a no-op.
create table stock_movements (
  org_id      text   not null check (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  movement_id bigint generated always as identity,
  product_id  bigint not null,
  quantity    int    not null check (quantity <> 0 and quantity between -1000000 and 1000000),
  reason      text   not null check (reason in ('receipt', 'sale', 'adjustment', 'count')),
  ref         text   check (ref is null or length(ref) <= 100),
  note        text   check (note is null or length(note) <= 500),
  created_by  text   not null,
  created_at  timestamptz not null default now(),
  primary key (org_id, movement_id),
  foreign key (org_id, product_id) references products (org_id, product_id),
  unique (org_id, ref, product_id)
);
create index stock_movements_product on stock_movements (org_id, product_id);

-- A purchase order and its lines. The status moves only forward:
--   pending_approval -> approved -> received
--   pending_approval -> rejected | expired
--   approved         -> expired (no delivery after every reminder)
-- run_id is the id of the PurchaseOrderWorkflow instance that drives it.
create table purchase_orders (
  org_id          text   not null check (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  po_id           bigint generated always as identity,
  po_ref          text   not null check (po_ref ~ '^PO-[0-9]{4,10}$'),
  supplier_id     bigint not null,
  status          text   not null default 'pending_approval'
                  check (status in ('pending_approval', 'approved', 'received', 'rejected', 'expired')),
  note            text   check (note is null or length(note) <= 500),
  run_id          uuid   not null unique,
  created_by      text   not null,
  created_at      timestamptz not null default now(),
  decided_by      text,
  decided_at      timestamptz,
  decision_note   text   check (decision_note is null or length(decision_note) <= 500),
  received_by     text,
  received_at     timestamptz,
  reminders_sent  int    not null default 0,
  last_reminder_at timestamptz,
  status_reason   text   check (status_reason is null or length(status_reason) <= 500),
  primary key (org_id, po_id),
  unique (org_id, po_ref),
  foreign key (org_id, supplier_id) references suppliers (org_id, supplier_id)
);

create table purchase_order_lines (
  org_id     text   not null check (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  po_id      bigint not null,
  product_id bigint not null,
  quantity   int    not null check (quantity between 1 and 1000000),
  unit_cost  numeric(12, 2) not null check (unit_cost >= 0),
  primary key (org_id, po_id, product_id),
  foreign key (org_id, po_id) references purchase_orders (org_id, po_id),
  foreign key (org_id, product_id) references products (org_id, product_id)
);

-- Bulk stock counts from a CSV, processed in the background by a queue.
create table stock_imports (
  org_id         text not null check (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  import_id      uuid not null,
  started_by     text not null,
  total_rows     int  not null check (total_rows between 1 and 2000),
  rows_done      int  not null default 0,
  rows_failed    int  not null default 0,
  status         text not null default 'running' check (status in ('running', 'finished', 'refused')),
  refused_reason text,
  created_at     timestamptz not null default now(),
  finished_at    timestamptz,
  primary key (org_id, import_id)
);

create table stock_import_rows (
  org_id     text not null,
  import_id  uuid not null,
  row_number int  not null check (row_number >= 1),
  outcome    text not null check (outcome in ('done', 'failed')),
  reason     text check (reason is null or length(reason) <= 500),
  primary key (org_id, import_id, row_number),
  foreign key (org_id, import_id) references stock_imports (org_id, import_id)
);
