Live MCP URL: https://learn-mcp-step-15.asadullah-shafique.workers.dev/mcp
Done when: (your words: what "done" means for this step)
Database status (9 Dec 2026): a read-only check found that the database logins in this step's .env no longer work on its Neon branch (most likely the free plan's branch expiry). The code, tests and screenshots above are from when the step was built and graded; the live server cannot reach its data until the branch is restored.
Screenshots: only chatgpt.png is attached for this step. When I built and tested it, Claude was on its weekly usage limit, so I tested this step in ChatGPT only, and there is no claude.png.

# Step 15 notes: business events with the MCP Events extension

## What is here

Step 15 starts from a copy of step 14. The server now tells clients when
something happens in the business, with the Events extension
(`io.modelcontextprotocol/events`), and keeps a plain tool as the fallback.

The two events (`src/events.ts`):

| Event | When | Payload (small, ids not records) |
|---|---|---|
| `order.created` | `create_order` or `submit_draft` saves an order | `order_ref`, `order_date`, `customer_name`, `total`, `line_count`. Never an email or address |
| `sales.threshold_reached` | A month's sales reach the company's `monthly_revenue_target` (set by an admin with `update_company_playbook`) | `month`, `total`, `threshold`. At most once per company per month |

Bulk imports (step 12) do **not** fire events: they load past orders, which
are history, not news. (`createOrder(..., { events: false })`.)

How an event travels:

1. **Outbox, same transaction.** `createOrder` writes the order AND its event
   rows into `event_outbox` (`db/migrations/0013_event_outbox.sql`) in one
   transaction. A rolled-back order leaves no event; a committed order always
   has one. A per-company advisory lock makes rows commit in cursor order, so
   a poller never skips one.
2. **Queue, after the commit.** `publishPending` sends the new event ids to
   the `learn-mcp-step-15-events` queue (with the tenant envelope). If that
   fails, the tool still succeeds and the rows wait in the outbox; the next
   publish sends them. A slow webhook receiver never slows `create_order`.
3. **Consumer, signed webhooks.** `processEventMessage`
   (`src/event-delivery.ts`) loads the event in the envelope's company, asks
   that company's `CompanyEvents` Durable Object for subscribers, re-checks
   each subscriber's membership, and POSTs a signed body (Standard Webhooks:
   `webhook-id`, `webhook-timestamp`, `webhook-signature: v1,...`). When every
   subscriber has it, `published_at` is set.
4. **No duplicates.** A published event is never sent again (`duplicate`). On
   a retry, subscribers that already got it are skipped (the object remembers
   the last 200 event ids per subscription). The `webhook-id` is the same on
   every retry, so a receiver can also ignore a copy.

The Events methods (`src/events-extension.ts`):

- `events/list`: both events, `delivery: ["poll", "webhook"]`, with JSON
  schemas made from the Zod schemas.
- `events/poll`: `cursor: null` starts at the head (with `maxAgeMs` it
  replays recent history); then the events after the cursor, oldest first,
  with `hasMore` and `nextPollMs` (5000 ms).
- `events/subscribe` (webhook): the secret must be `whsec_` plus base64 of 24
  to 64 bytes. The URL is checked (see below). Before any event is sent, the
  receiver must echo a signed challenge (`{"type":"verification","challenge":"..."}`).
  Subscriptions last 1 day by default, at most 7.
- `events/unsubscribe`: removes only the caller's own subscription.
- Push (`events/stream`) is **not** built: this server is stateless, and a
  stream per subscriber would need an object to hold each connection. A
  client asking for it gets -32601, and `events/list` never offers it.

Webhook URL checks (`src/webhook.ts`), at subscribe time AND before every
delivery: https only, default port, no user name or password; no private,
local, link-local (169.254.x, the cloud metadata address), carrier-grade NAT,
documentation or multicast IPs, including tricks like `https://2130706433/`
or `[::ffff:127.0.0.1]`; no `localhost`, `.local`, `.internal` or single-label
names; the name's DNS answers (A and AAAA, via DNS over HTTPS) must be public;
redirects are never followed. A receiver that answers 410 is removed; one that
fails 12 times in a row is dropped.

The fallback tool: `list_recent_events` (read-only, `name` and `limit` only).
It reads the same outbox, so clients without the extension see the same
events.

## Where subscriptions live: the trade-off (my decision)

The step asked me to choose between each user's `UserState` object (step 11)
and one object per company. I chose **one `CompanyEvents` object per company**,
named `org:<orgId>` from the verified token.

- **Per user (UserState):** simple, and a user's subscriptions sit with their
  other state. But `sales.threshold_reached` is company-wide, so delivery
  would have to find every subscribed user in the company: a list of users
  kept somewhere else, and one call per user's object for every event.
- **Per company (my choice):** one place to look up every subscriber for an
  event, in one call. The cost: it holds every member's subscriptions and
  webhook secrets. So each subscription records its owner, only the owner can
  remove it, and delivery re-checks the owner's membership in D1 right before
  sending. A removed member gets only a `terminated` notice with no event data.
- **Threshold state** ("was this month's event already sent?") is NOT in a
  Durable Object. It is the outbox's unique `(org_id, dedup_key)` with
  `threshold:YYYY-MM`, written in the same transaction as the order, so it can
  never drift from the orders.

## Example flow: event to task or widget

1. An admin sets a target: "Set our monthly revenue target to 500000."
   (`update_company_playbook`)
2. Orders arrive (`create_order`). The order that brings December to 500,000
   writes `sales.threshold_reached` `{ month: "2026-12", total: 503200, threshold: 500000 }`.
3. A client with Events (poll or webhook) receives it. A client without it
   sees it when the user asks "Anything new?" (`list_recent_events`).
4. The model offers the next step, as the event description suggests:
   "December reached its target. Shall I build a December sales report?"
   then calls `generate_sales_report` (`from: "2026-12"`, `months: 1`), which
   runs as a **task** (step 14) in clients with Tasks; or it calls
   `get_sales_summary` to show the **sales chart widget** (step 9).

No event ever starts work on its own: the event is data, and the model still
asks the user and calls a tool with the user's own token.

No new npm packages.

## Test results

| Where | Command | Result |
|---|---|---|
| Claude's sandbox, PostgreSQL 16 + pgvector, two databases | `npm test` | 17 files, **224 passed, 1 skipped (225)** |
| Claude's sandbox, no database | `npm test` | 13 files passed, 4 skipped; **82 passed, 143 skipped (225)** |
| Claude's sandbox | `npm run typecheck` | no errors |
| Claude's sandbox | `npm run check:queries` | passed (`event_outbox` added to its table list) |
| Claude's sandbox | `npx wrangler deploy --dry-run` | builds; 5,854 KiB, 1,236 KiB gzipped |
| Your PC, Neon `step-11-test` (shared + dedicated) | `npm test` + `npm run typecheck` | 0 type errors; `check:queries` passed; retrieval 8/10 + 2/2 abstentions; Vitest: 17 files passed (17), **224 passed, 1 skipped (225)** (`1187.50s`) |
| Claude and ChatGPT | prompts below | ChatGPT: set target 30,000 → created `WEB-17639F64` (36,800) → `list_recent_events` showed both `order.created` and `sales.threshold_reached` → built 2026-12 report (`chatgpt.png`, 7 Dec 2026). Claude testing + `claude.png` + defence video pending Tuesday reset. |

`test/events.test.ts` is new (20 tests: 8 without a database, 12 with it).
The webhook receivers and DNS are faked by replacing `fetch`; the tests catch
what `create_order` sends to the queue and run the consumer on those exact
messages. What they prove:

- Discovery lists the extension; `events/list` has both events (poll and
  webhook, no push); `events/stream` gets -32601.
- Unsafe webhook URLs are refused (15 cases, including the metadata address,
  number tricks and a public name whose DNS points at 10.x).
- Bad secrets are refused. The signature matches a value I computed
  separately with Python's `hmac` module, and the tests check each received
  signature with their own HMAC code.
- The outbox row is written with the order; a rolled-back order leaves none.
- The threshold fires once per month, not on the next order, and not for a
  company without a target.
- Poll: starts at the head, returns new events after the cursor, replays with
  `maxAgeMs`, refuses a bad cursor.
- **Tenant isolation:** B's poll (even from cursor `0`) and B's
  `list_recent_events` show none of A's events; A's event goes only to A's
  webhook, never to B's; a message pairing B's envelope with A's event id is
  dropped and sends nothing; B can't unsubscribe A's webhook; the connector
  acting as B sees no A rows in `event_outbox`, and RLS is forced on it.
- **Duplicates:** the same message twice is delivered once; after a 503 the
  retry sends the event once more and then never again; the `webhook-id` is
  the same on the retry.
- **Authority at run time:** a subscriber removed from the company while an
  event waits gets only a `terminated` notice, and their subscription is gone.
- DNS is checked again at delivery: a name that now points inside a network
  is dropped.

A note on the test log: lines like `uncaught exception ... User called
terminate` come from step 14's task-cancel tests (the Workflow test engine
logs the terminate). Step 14's own run shows the same three lines. They are
not failures.

## Client support (fill in on the day you test)

From the step README (as of November 2026): the client support matrix lists
**no Events support in Claude** yet and **webhook-only support in ChatGPT**.
Check https://modelcontextprotocol.io/extensions/client-matrix on the day you
test and write what you saw here: ChatGPT did not register a webhook subscription and used the `list_recent_events` tool fallback cleanly (`order.created` + `sales.threshold_reached`); Claude testing pending Tuesday reset.

So in practice:

- **Claude:** use the fallback. "What happened recently in sales?" calls
  `list_recent_events`. Screenshot that for `claude.png`.
- **ChatGPT:** if it subscribes by webhook, its endpoint must pass our
  verification challenge. If it doesn't (or the subscribe fails), use the
  fallback the same way and note it here for `chatgpt.png`.

## Before you can deploy

1. Neon: create branch `step-15` from `step-14` (the last free slot, 10 of
   10; see the branch note in step 14's NOTES.md). Point `.env` at it and run
   `npm run migrate:all` (applies `0013`).
2. `npx wrangler whoami`, then a new D1 `learn-mcp-step-15-auth` (apply
   migrations with `--remote`), KV `learn-mcp-step-15-settings`, two
   Hyperdrive configs for the branch (`--caching-disabled`), and four queues:
   `learn-mcp-step-15-order-imports`, `learn-mcp-step-15-order-imports-dlq`,
   `learn-mcp-step-15-events` and `learn-mcp-step-15-events-dlq`. Paste the
   ids over `REPLACE-WITH-STEP-15-...` in `wrangler.jsonc`. The Workflow and
   the new `CompanyEvents` Durable Object (migration tag `v2`) are created by
   the deploy.
3. A NEW `BETTER_AUTH_SECRET` (`.dev.vars` and `npx wrangler secret put`).
4. `npm install`, `npm test`, `npm run deploy`.

## Prompts to try in Claude and ChatGPT (signed in as an admin)

1. "Set our monthly revenue target to 30000." (`update_company_playbook`)
2. "Create an order for Hassan Traders: 2 Floor Cleaner 5L." Use a customer
   and product that exist in YOUR company (`list_orders` shows them). Repeat
   until this month passes the target.
3. "What happened recently in sales?" → `list_recent_events` shows
   `order.created` for each order and one `sales.threshold_reached`.
4. "Great, build a report for this month." → `generate_sales_report` (a task
   in Claude, a run id elsewhere), as in the example flow above.

How to confirm an event went through the queue: Cloudflare dashboard →
Queues → `learn-mcp-step-15-events` shows messages arriving, and
`npx wrangler tail learn-mcp-step-15` shows a log line if a delivery fails.

## Screenshots and tag

- Real `claude.png` and `chatgpt.png` in this folder showing an event being
  received, or `list_recent_events` plus a note on client support.
- Commit, then tag `step-15-done` in GitHub Desktop (History, right-click the
  commit, Create Tag…, then Push origin).
- Step 15 ends a milestone: record the **project defence** (up to five
  minutes) and put its link here: (fill in)

## Defence prep sheet (practise saying these in your own words)

**1. It works (30 seconds).** Show `list_recent_events` after creating an
order, then the threshold event after setting a low target.

**2. One tool end to end: `create_order` (about 2 minutes).**

1. The client sends `tools/call create_order` with a bearer token.
2. `worker.ts` verifies the token and re-reads my membership and role in D1
   (`identity.ts`), then builds ONE tenant context (company, user, role).
3. The tool takes one token from my rate limit (my `UserState` Durable
   Object, named `org:<orgId>:user:<userId>`).
4. `forTenant` opens a transaction through Hyperdrive as `stockroom_app` and
   sets `app.tenant_id` to my company for this transaction only.
5. `createOrder` finds the customer and products (row-level security hides
   other companies), inserts the order and lines, and writes `order.created`
   (and maybe `sales.threshold_reached`) to the outbox. All one transaction.
6. After the commit, `publishPending` sends the event id to the queue.
7. The consumer later delivers it to my company's webhook subscribers.

**3. One tenant-isolation decision (about 1 minute).** "The queue message
carries a tenant envelope, but the consumer does not trust it. It loads the
event with `org_id = $1` from the envelope under row-level security, so a
message that pairs company B with company A's event id finds nothing. And
it asks only that company's `CompanyEvents` object for subscribers, so A's
event can never reach B's webhook. The test 'forged envelope' proves it."

**4. One change I made (about 1 minute).** Pick one you understand, for
example: "Events go through an outbox in the same transaction, not straight
to the queue. Before, a crash between saving the order and sending the event
could lose the event; now the event is saved with the order or not at all."

Questions to be ready for:

- Why not send to the queue inside the transaction? (The queue is not part of
  the database transaction; a rollback can't take a message back.)
- Why check the webhook URL yourself when Cloudflare blocks private IPs?
  (The platform rule is not in my code or tests; a different host might not
  have it.)
- What if the receiver gets the same event twice? (It can ignore it by
  `webhook-id`; my server also avoids sending it twice.)

## To learn later (honest note)

All of the code in this step was drafted by Claude. Before I rely on it I must
understand and test it myself:

- The transactional outbox: why the event row and the order must share one
  transaction, and why publishing comes after the commit.
- Why `pg_advisory_xact_lock` makes the poll cursor safe.
- How Standard Webhooks signing works, and why the receiver must echo a
  challenge before we send events.
- Why a webhook URL is checked again at delivery (DNS can change), and what
  server-side request forgery is.
- The Events wire format came from a summary of the Events docs and SEP-3415
  (the full spec text was cut off, and I could not open the ext-events repo
  from Claude's sandbox). Error codes and the exact verification body may
  differ. Check them against https://modelcontextprotocol.io/extensions/events/overview.
- Gaps I know about: no push (`events/stream`); no replay to webhooks (they
  start at the head); no cron sweeper, so an event whose queue send failed
  waits for the next order before its webhook goes out (poll still sees it).
- I have not tested any real client yet. Run `npm test` on my PC and fill in
  the table above.

## 5-minute lesson

An event is the server saying "something happened" without being asked. Here
`create_order` saves the order and a small event row together. After the save,
the event's id goes to a queue, and the queue's consumer posts it, signed, to
every webhook my company subscribed, checking each subscriber is still a
member. Clients can also poll with a cursor ("anything after 41?"). Every
event has an id, so a copy can be ignored. Clients without Events use
`list_recent_events`. An event is only data: the model still asks the user
before it starts a report or shows a chart.

## Reflection (three lines, in your own words)

- What I learned: (write this yourself)
- What was hard and how I got past it: (write this yourself)
- What I will learn next on my own: (write this yourself)
