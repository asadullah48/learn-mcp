-- 0014: plans and each company's billing record (step 20).
--
-- plans is the price list: one row per plan, the same for every company, so
-- it has no org_id and the connector role may only read it. The numbers must
-- match PLANS in src/billing.ts (a test checks the code side).
--
-- company_billing is one row per company: its plan and its Stripe customer.
-- It is written only by the Stripe webhook (src/worker.ts), after the
-- signature is verified, for the company named in the Checkout metadata the
-- SERVER set. last_event_id makes a replayed event change nothing.
-- The monthly usage counter is NOT here: it lives in the company's
-- CompanyBilling Durable Object, where one company's calls are counted one
-- at a time (src/company-billing.ts).

create table plans (
  plan               text primary key check (plan in ('free', 'pro', 'team')),
  title              text not null,
  monthly_tool_calls integer not null check (monthly_tool_calls > 0),
  price_usd_month    numeric(8, 2) not null check (price_usd_month >= 0)
);

insert into plans (plan, title, monthly_tool_calls, price_usd_month) values
  ('free', 'Free', 1000, 0),
  ('pro', 'Pro', 20000, 29),
  ('team', 'Team', 100000, 99);

grant select on plans to stockroom_app;

create table company_billing (
  org_id             text primary key,
  plan               text not null default 'free' references plans (plan),
  status             text not null default 'active' check (status in ('active', 'canceled')),
  stripe_customer_id text check (stripe_customer_id is null or stripe_customer_id ~ '^cus_[A-Za-z0-9]{1,64}$'),
  last_event_id      text check (last_event_id is null or length(last_event_id) <= 100),
  updated_at         timestamptz not null default now()
);

grant select, insert, update on company_billing to stockroom_app;
revoke truncate on company_billing from current_user;

alter table company_billing enable row level security;
alter table company_billing force row level security;
create policy tenant_isolation on company_billing
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));
