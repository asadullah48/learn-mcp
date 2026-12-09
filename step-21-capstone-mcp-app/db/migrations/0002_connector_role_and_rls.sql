-- 0002: least privilege and row-level security (book lessons 19.8 to 19.10).
--
-- Two roles:
--   * the OWNER role (MIGRATION_DATABASE_URL) owns the tables and runs migrations.
--   * the CONNECTOR role, stockroom_app, is the only role the Worker uses: it
--     reads and writes business rows, but can't change the schema, can't
--     TRUNCATE (row-level security does not apply to TRUNCATE) and must not
--     have BYPASSRLS.
-- Create stockroom_app with `npm run role:create` BEFORE this migration, never
-- in the Neon console (console roles join neon_superuser and get BYPASSRLS).

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'stockroom_app') then
    raise exception 'Create the stockroom_app role first (npm run role:create), then re-run the migration.';
  end if;
  if exists (select 1 from pg_roles where rolname = 'stockroom_app'
             and (rolbypassrls or rolsuper or rolcreaterole or rolcreatedb)) then
    raise exception 'stockroom_app must not be a superuser or have BYPASSRLS, CREATEROLE or CREATEDB. Delete it in Neon and run npm run role:create.';
  end if;
  if exists (select 1 from pg_auth_members m join pg_roles r on r.oid = m.member
             where r.rolname = 'stockroom_app') then
    raise exception 'stockroom_app must not be a member of any role (console roles join neon_superuser). Delete it in Neon and run npm run role:create.';
  end if;
end $$;

revoke all on all tables in schema public from stockroom_app;
revoke create on schema public from stockroom_app;
revoke create on schema public from public;
grant usage on schema public to stockroom_app;

-- Only what the tools need. Movements, import rows and order lines are never
-- updated or deleted by the app: history is append-only.
grant select, insert, update on company_settings, suppliers, products, purchase_orders, stock_imports to stockroom_app;
grant select, insert on stock_movements, purchase_order_lines, stock_import_rows to stockroom_app;
-- The identity columns need their sequences.
grant usage on all sequences in schema public to stockroom_app;

revoke truncate on company_settings, suppliers, products, stock_movements, purchase_orders,
  purchase_order_lines, stock_imports, stock_import_rows from current_user;

-- FORCE makes the policy apply to the table owner too. No company set means
-- current_setting(..., true) is NULL, and org_id = NULL is never true: no rows.
do $$
declare t text;
begin
  foreach t in array array['company_settings', 'suppliers', 'products', 'stock_movements',
                           'purchase_orders', 'purchase_order_lines', 'stock_imports', 'stock_import_rows']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy tenant_isolation on %I
         using (org_id = current_setting(''app.tenant_id'', true))
         with check (org_id = current_setting(''app.tenant_id'', true))', t);
  end loop;
end $$;
