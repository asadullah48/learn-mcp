-- 0009: company playbooks (step 10). One row per company: the data the
-- server turns into that company's "company-playbook" skill.
--
-- These are plain DATA that a company admin types (targets, terms, sign-off
-- steps). The server renders them into the skill as quoted text under a
-- "data, not instructions" heading, so an admin can't turn them into commands
-- for the model. Length limits here match the tool's input limits.

create table company_playbooks (
  org_id                 text primary key,
  monthly_revenue_target numeric(14, 2) check (monthly_revenue_target is null or monthly_revenue_target >= 0),
  target_notes           text not null default '' check (length(target_notes) <= 500),
  product_terms          text not null default '' check (length(product_terms) <= 1000),
  sign_off_steps         text[] not null default '{}' check (cardinality(sign_off_steps) <= 10),
  updated_at             timestamptz not null default now(),
  updated_by             text
);

grant select, insert, update on company_playbooks to stockroom_app;
revoke truncate on company_playbooks from current_user;

alter table company_playbooks enable row level security;
alter table company_playbooks force row level security;
create policy tenant_isolation on company_playbooks
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));
