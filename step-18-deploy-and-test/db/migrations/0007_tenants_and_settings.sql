-- 0007: multi-tenancy (step 7). Two new tables, both under the same
-- row-level security as the business tables.
--
-- tenants: which tier each company is on. No row means "shared", so a new
-- company works the moment it signs up. A "dedicated" company names the
-- Hyperdrive binding of its own database. Only the OWNER writes this table
-- (npm run tenant:set); the connector role can only read its own row.
-- The router reads it from the SHARED database. The same migration also runs
-- on every dedicated database (npm run migrate:all), where it stays empty.
--
-- company_settings: per-company settings, the source of truth for the
-- settings tools. Workers KV only caches them.

create table tenants (
  org_id           text primary key,
  tier             text not null default 'shared' check (tier in ('shared', 'dedicated')),
  -- Only a Worker binding NAME, never a connection string.
  database_binding text check (database_binding ~ '^HYPERDRIVE_[A-Z0-9_]{1,40}$'),
  created_at       timestamptz not null default now(),
  check ((tier = 'shared' and database_binding is null)
      or (tier = 'dedicated' and database_binding is not null))
);

create table company_settings (
  org_id            text primary key,
  currency          text not null default 'PKR' check (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start smallint not null default 7 check (fiscal_year_start between 1 and 12),
  sales_threshold   numeric(14, 2) not null default 0 check (sales_threshold >= 0),
  updated_at        timestamptz not null default now(),
  updated_by        text
);

grant select on tenants to stockroom_app;
grant select, insert, update on company_settings to stockroom_app;
revoke truncate on tenants, company_settings from current_user;

do $$
declare t text;
begin
  foreach t in array array['public.tenants', 'public.company_settings']
  loop
    execute format('alter table %s enable row level security', t);
    execute format('alter table %s force row level security', t);
    execute format(
      'create policy tenant_isolation on %s
         using (org_id = current_setting(''app.tenant_id'', true))
         with check (org_id = current_setting(''app.tenant_id'', true))', t);
  end loop;
end $$;
