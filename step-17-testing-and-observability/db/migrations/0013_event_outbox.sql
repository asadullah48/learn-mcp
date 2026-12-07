-- 0013: the event outbox for the Events extension (step 15).
--
-- The transactional outbox pattern: create_order writes its event row HERE,
-- in the SAME transaction as the order. So:
--   - a rolled-back order never leaves an event behind, and
--   - a committed order always has its event, even if publishing it to the
--     queue fails afterwards (the row waits here and is sent again later).
-- After the commit, the server sends the row's event_id to a queue; the
-- queue consumer delivers it to webhook subscribers and sets published_at.
-- events/poll and list_recent_events read this table directly.
--
-- seq is the poll cursor. create_order takes a per-company advisory lock
-- before it writes here, so within one company rows commit in seq order and
-- a poller never skips a row that commits late.
--
-- dedup_key makes an event happen at most once: sales.threshold_reached uses
-- 'threshold:YYYY-MM', so a month's target fires one event, however many
-- orders cross it. Under the same forced row-level security as every
-- business table.

create table event_outbox (
  org_id        text not null,
  seq           bigint generated always as identity,
  event_id      uuid not null default gen_random_uuid(),
  name          text not null check (name in ('order.created', 'sales.threshold_reached')),
  data          jsonb not null check (pg_column_size(data) <= 4096),  -- small payloads only
  dedup_key     text check (length(dedup_key) <= 100),
  created_at    timestamptz not null default now(),
  queued_at     timestamptz,                    -- last time it was sent to the queue
  published_at  timestamptz,                    -- every webhook subscriber has it
  primary key (org_id, seq),
  unique (org_id, event_id),
  unique (org_id, dedup_key)
);

-- "What is still waiting to be published?" (publishPending).
create index event_outbox_unpublished on event_outbox (org_id, seq) where published_at is null;
-- events/poll and list_recent_events: one company, one event name, in order.
create index event_outbox_by_name on event_outbox (org_id, name, seq);

grant select, insert, update on event_outbox to stockroom_app;

alter table event_outbox enable row level security;
alter table event_outbox force row level security;
create policy tenant_isolation on event_outbox
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));
