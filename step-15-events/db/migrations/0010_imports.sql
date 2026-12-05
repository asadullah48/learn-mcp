-- 0010: background order imports (step 12).
--
-- imports:      one row per bulk_import_orders call: who started it, how many
--               rows, and how far it got. get_import_status reads it.
-- import_rows:  one row per CSV row once it has been handled, done or failed.
--               Its primary key (company, import, row number) is what makes the
--               queue consumer safe to run twice: a retried message finds the
--               row already there and skips it, so no order is created twice.
-- Both under the same forced row-level security as every business table.

create table imports (
  org_id          text not null,
  import_id       uuid not null,
  started_by      text not null,
  status          text not null default 'running' check (status in ('running', 'finished', 'refused')),
  total_rows      int  not null check (total_rows between 1 and 2000),
  rows_done       int  not null default 0,
  rows_failed     int  not null default 0,
  refused_reason  text check (length(refused_reason) <= 500),
  created_at      timestamptz not null default now(),
  finished_at     timestamptz,
  primary key (org_id, import_id)
);

create table import_rows (
  org_id      text not null,
  import_id   uuid not null,
  row_number  int  not null check (row_number >= 1),
  outcome     text not null check (outcome in ('done', 'failed')),
  order_ref   text,
  reason      text check (length(reason) <= 500),
  created_at  timestamptz not null default now(),
  primary key (org_id, import_id, row_number),
  foreign key (org_id, import_id) references imports (org_id, import_id)
);

grant select, insert, update on imports, import_rows to stockroom_app;
revoke truncate on imports, import_rows from current_user;

do $$
declare t text;
begin
  foreach t in array array['public.imports', 'public.import_rows']
  loop
    execute format('alter table %s enable row level security', t);
    execute format('alter table %s force row level security', t);
    execute format(
      'create policy tenant_isolation on %s
         using (org_id = current_setting(''app.tenant_id'', true))
         with check (org_id = current_setting(''app.tenant_id'', true))', t);
  end loop;
end $$;
