-- 0012: report periods and task states (step 14).
--
-- Step 13 built one calendar year. Step 14's generate_sales_report task can
-- cover any run of 1 to 36 months, and a report longer than 12 months first
-- asks the user to confirm (the task's input_required state). So a run now
-- records its period, the number of orders in it (shown in the question),
-- and two new states: awaiting_confirmation and cancelled.

alter table sales_reports
  add column period_start  date,
  add column period_months int check (period_months between 1 and 36),
  add column period_orders int check (period_orders >= 0);

-- Fill in the period for step 13's existing runs (all companies). Row-level
-- security is forced even for the owner, so lift it for this one statement,
-- inside this migration's transaction, and force it again straight after.
alter table sales_reports no force row level security;
alter table sales_reports disable row level security;
update sales_reports
   set period_start = make_date(report_year, 1, 1), period_months = 12
 where period_start is null;
alter table sales_reports enable row level security;
alter table sales_reports force row level security;

alter table sales_reports
  alter column period_start set not null,
  alter column period_months set not null,
  add constraint sales_reports_period_starts_on_day_1 check (extract(day from period_start) = 1);

alter table sales_reports drop constraint sales_reports_status_check;
alter table sales_reports add constraint sales_reports_status_check
  check (status in ('running', 'awaiting_confirmation', 'awaiting_approval', 'published', 'refused', 'expired', 'failed', 'cancelled'));
