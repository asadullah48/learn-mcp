-- 0006: least privilege and row-level security (book lessons 19.8 to 19.10).
--
-- Two roles:
--   * the OWNER role (the one in MIGRATION_DATABASE_URL) owns the tables and
--     runs migrations.
--   * the CONNECTOR role, stockroom_app, is the only role the Worker uses. It
--     can read and write business rows, but can't change the schema, can't
--     TRUNCATE (row-level security does not apply to TRUNCATE) and must not
--     have BYPASSRLS.
-- Create stockroom_app with `npm run role:create` BEFORE this migration. Don't
-- create it in the Neon console: console roles join neon_superuser and get
-- BYPASSRLS, CREATEROLE and CREATEDB, and the owner can't take those away.
-- This file never contains a password.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'stockroom_app') then
    raise exception 'Create the stockroom_app role first (npm run role:create), then re-run the migration.';
  end if;
  if exists (select 1 from pg_roles where rolname = 'stockroom_app'
             and (rolbypassrls or rolsuper or rolcreaterole or rolcreatedb)) then
    raise exception 'stockroom_app must not be a superuser or have BYPASSRLS, CREATEROLE or CREATEDB. Delete it in Neon and run npm run role:create.';
  end if;
  -- Membership would hand it another role's rights (on Neon, neon_superuser
  -- can read and write every table), so it must belong to no role at all.
  if exists (select 1 from pg_auth_members m join pg_roles r on r.oid = m.member
             where r.rolname = 'stockroom_app') then
    raise exception 'stockroom_app must not be a member of any role (console roles join neon_superuser). Delete it in Neon and run npm run role:create.';
  end if;
end $$;

-- Start from nothing, then grant only what the tools need.
revoke all on all tables in schema public from stockroom_app;
revoke all on all tables in schema staging from stockroom_app;
revoke create on schema public from stockroom_app;
revoke create on schema public from public;
grant usage on schema public, staging to stockroom_app;

grant select, insert, update, delete
  on customers, categories, products, orders, order_items
  to stockroom_app;
-- compare_designs reads the imported spreadsheet, nothing else in staging.
grant select on staging.flat_sales to stockroom_app;

-- TRUNCATE skips row-level security and empties a table for EVERY company,
-- so no role may do it: not the connector (granted nothing above) and not
-- the owner either. The owner has every right by default, so revoke it here.
revoke truncate on customers, categories, products, orders, order_items,
  staging.flat_sales from current_user;

-- Row-level security on every business table. ENABLE turns it on; FORCE makes
-- it apply to the table owner too, so even a migration or script has to name
-- a company. The policy has no TO clause, so it covers every role.
-- current_setting('app.tenant_id', true) returns NULL when no company is set,
-- and org_id = NULL is never true: no company set means no rows.
do $$
declare t text;
begin
  foreach t in array array['public.customers', 'public.categories', 'public.products',
                           'public.orders', 'public.order_items', 'staging.flat_sales']
  loop
    execute format('alter table %s enable row level security', t);
    execute format('alter table %s force row level security', t);
    execute format(
      'create policy tenant_isolation on %s
         using (org_id = current_setting(''app.tenant_id'', true))
         with check (org_id = current_setting(''app.tenant_id'', true))', t);
  end loop;
end $$;
