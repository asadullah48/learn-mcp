-- 0011: year-end sales reports built by a Cloudflare Workflow (step 13).
--
-- One row per report run. start_sales_report writes it, the Workflow fills in
-- current_step and the finished report, approve_report records who approved,
-- and the final publish step sets status to published (or refused, with a
-- reason, if the approver or the starter lost their rights in the meantime).
-- get_report_status reads it, so the model never needs the Workflow engine to
-- see a company's report. Under the same forced row-level security as every
-- business table.

create table sales_reports (
  org_id          text not null,
  run_id          uuid not null,                  -- also the Workflow instance id
  started_by      text not null,
  report_year     int  not null check (report_year between 2000 and 2100),
  status          text not null default 'running'
                  check (status in ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  current_step    text not null default 'queued' check (length(current_step) <= 100),
  report          jsonb,                          -- the finished summary (small: top 10s and 12 months)
  approved_by     text,
  refused_reason  text check (length(refused_reason) <= 500),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  published_at    timestamptz,
  primary key (org_id, run_id)
);

create index sales_reports_recent on sales_reports (org_id, created_at desc);

grant select, insert, update on sales_reports to stockroom_app;

alter table sales_reports enable row level security;
alter table sales_reports force row level security;
create policy tenant_isolation on sales_reports
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));
