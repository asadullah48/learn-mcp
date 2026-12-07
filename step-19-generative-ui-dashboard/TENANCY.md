# TENANCY.md: how Stockroom keeps companies apart (step 7, extended in steps 8 to 15)

This is the decision record for multi-tenancy in the step 7 server. Stockroom's
customers are small distributors and retailers. Each one is a **company**
(a tenant). One server serves all of them, and one company must never see,
change or even detect another company's data.

Sources: book lessons 18.9, 18.10, 18.12, 18.14, 19.7, 19.9, 19.11, 19.12,
the field guide checklists F7 and F9, and the
[Neon multitenancy guide](https://neon.com/docs/guides/multitenancy).

## 1. The three isolation models

| | **Shared schema + RLS** (pool) | **Schema per company** (bridge) | **Database (or Neon project) per company** (silo) |
|---|---|---|---|
| **Isolation** | Logical. Every row has `org_id`; row-level security, forced, blocks other companies even if a query forgets `WHERE`. One mistake in a policy affects everyone. | Better. Separate tables per company, but the same database, roles and connection pool. A wrong `search_path` reads another company's schema. | Strongest. Separate database (or project) and credentials. A bug in one company's query can't even name another company's tables. |
| **Cost** | Lowest. One database and one Hyperdrive config for everyone. | Low compute, but catalog size grows with every company (thousands of schemas slow Postgres down). | Highest. One database and one Hyperdrive config per company; on Neon a project per company also multiplies branches and compute. |
| **Migrations** | Run once. | Run once per schema (N runs, can half-fail). | Run once per database (N runs). Needs a script that migrates every database and stops on the first failure. |
| **Noisy neighbours** | One busy company slows everyone. Needs per-company limits. | Same as pool (shared compute). | None between silos: each has its own compute. |
| **Backups and restore** | Whole-database backups. Restoring ONE company means picking its rows out. | Per-schema dump is possible, but restore is still manual. | Per-company backup, restore and branching come for free. Deleting a company is dropping a database. |
| **Compliance** | Hard to promise "your data is in its own database" or its own region. | Partly. | Easy: own database, own region, own keys, and a clean delete. |
| **Fit** | Many small companies. | Rarely the best of both on Neon. | Few big or regulated companies that pay for it. |

## 2. Decision

- **Shared schema with forced row-level security for most companies** (the
  "shared" tier). It is cheap, migrates once, and step 6 already proved the
  RLS layer. This is the default: a company with no row in `tenants` is shared.
- **A dedicated Neon database for an "enterprise" tier.** The company's row in
  `tenants` names a Hyperdrive binding (for example `HYPERDRIVE_ENTERPRISE`),
  which points to its own database (`stockroom_enterprise`). Its tables have
  the **same migrations and the same forced RLS policies**, so the dedicated
  tier is defence in depth, not a different code path.
- **Not schema per company.** On Neon it gives most of the migration cost of
  silos without their isolation, backup or compliance benefits.
- **Tools never know the tier.** They call `forTenant(env, tenant, fn)`; the
  router picks the database. The same tool code runs on both tiers, and the
  cross-tenant suite runs the same attacks against both.

## 3. How the tenant is resolved (one context per request)

1. `src/identity.ts` verifies the bearer token (issuer, audience `/mcp`,
   signature) and reads `org_id` from it. The company was chosen when the user
   connected (the company picker), and a token speaks for that one company for
   its whole life. A token with no company is refused with a 401.
2. On **every** request it re-checks in D1 that the user is still a member of
   that company and reads their **current** role. A removed member is refused
   on their next call; a demoted admin loses admin tools on their next call.
3. `src/worker.ts` builds a frozen `TenantContext`
   `{ orgId, userId, role, requestId, route() }` with `createTenantContext()`
   (`src/tenant.ts`). `route()` gives `{ tier, binding }`; it is looked up once
   per request, lazily, from the `tenants` table, and is retried if the lookup
   fails.
4. The context is passed to the MCP server. No tool, resource or prompt takes a
   company id or a user id as input (a test checks every input schema).

There is no "switch company" tool. To work in another company, the user
reconnects and picks it. `list_my_companies` says so.

## 4. Every place this server touches company data

| Where | What | How it gets the company |
|---|---|---|
| `describe_schema`, `compare_designs` | Table shapes, no rows | Needs only the context to be valid |
| `answer_business_question`, `list_orders`, `get_sales_summary` | Reads orders, customers, products | `forTenant()` → router → `set_config('app.tenant_id', orgId, true)` for one transaction, plus `org_id = $1` in every query (`check:queries` script) |
| `create_order` | Writes an order in one transaction | Same, and RLS `WITH CHECK` refuses a row for another company |
| `get_company_settings`, `update_company_settings` | `company_settings` table (Neon, RLS) | `forTenant()`; cache in KV |
| Workers KV `SETTINGS_KV` | Settings cache, 5 minutes | Key built only with `tenantKey(tenant, "settings")` = `org:<orgId>:settings`; deleted on update |
| `list_company_members`, `invite_member`, `remove_member` | D1 (Better Auth `member`, `invitation`) | Every query names `tenant.orgId`; admin role checked from the fresh D1 role |
| `list_my_companies` | D1 memberships of the caller | `tenant.userId` only |
| `tenants` table | Which database a company uses | Read with the company set (RLS is forced on it too); written only by the owner with `npm run tenant:set` |
| `search_sales_policy` (step 8) | `policy_passages` joined to `policy_documents` (Neon, pgvector, forced RLS) | `forTenant()` plus `p.org_id = $1 and d.org_id = $1`; the question is embedded **before** the transaction, so no company data goes to the model |
| `find_products` (step 8) | `products.description_embedding` | `forTenant()` plus `org_id = $1` |
| `add_policy_document` (step 8, admin) | Upserts `policy_documents`, replaces its `policy_passages` in ONE transaction | `forTenant()`; `org_id` comes from the context, never the input; RLS `WITH CHECK` refuses a row for another company |
| Workers AI (`AI` binding, bge-m3) | Receives the question or rule text to embed | Gets text only, never an org id; nothing is stored there |
| `npm run embed` (owner script) | Writes passages and product embeddings | Owner bypasses RLS, so every statement names `org_id = $1` explicitly |
| Resources (step 9) | Three `ui://stockroom/*.html` widgets (OrdersTable, SalesChart, OrderForm) | Static HTML, the same bytes for every company, no data inside; the suite checks A and B read identical text and that no other URI (such as `stockroom://org/<B>/orders`) can be read |
| `open_order_form` (step 9) | Customer names and cities, product names and prices, for the form | `forTenant()` plus `org_id = $1`; at most 100 of each |
| Widget call-backs (step 9) | OrderForm calls `create_order`; OrdersTable calls `list_orders` with a cursor | Through the host to `/mcp` with the user's own token, so the same tenant context and checks run; the widget never sends a company id |
| Skills (step 10) | `skills/list`, `skills/get`, `resources/read` of `skill://stockroom/...` | Shared `monthly-sales-review`: same for everyone, no company data. `company-playbook`: built per request from the caller's `company_playbooks` row via `forTenant()` plus `org_id = $1`; the URI names no company, so it can't point at another one; every answer is `cacheScope: "private"`, `ttlMs: 0` |
| `company_playbooks` table (step 10) | Target, terms, sign-off steps (Neon, forced RLS) | Written only by `update_company_playbook` (admin, role re-read each request); shown in the skill as quoted data, never as instructions |
| `UserState` Durable Object (step 11) | One per user per company: draft order, rate-limit log | Named only `tenantObjectName(tenant)` = `org:<orgId>:user:<userId>` from the token (`src/user-state-client.ts`); no tool takes a name or id; the same person in two companies gets two objects (tested) |
| `submit_draft` (step 11) | Turns the draft into an order in Neon | Same `createOrder()` inside `forTenant()` as `create_order`; the draft is cleared only after the commit |
| Rate limit (step 11) | 20 write calls per user per minute | Counted in that user's own object, so one company's script can't use up another's limit |
| `bulk_import_orders` (step 12, admin) | Writes one `imports` row, then sends batches of 50 rows to the `learn-mcp-step-12-order-imports` queue | `forTenant()` for the `imports` row; every message carries `tenantEnvelope(tenant)` (`orgId`, `userId`, `requestId`); the CSV has no company column, so a row can't name another company |
| Queue consumer (step 12, `src/imports.ts`) | Writes orders, `import_rows`, and the counts on `imports` | Reads the company and user ONLY from the envelope, checks the import exists **in that company and was started by that user**, then re-reads the user's role in D1 (`currentRole`) right before writing; removed or demoted → import marked `refused` with a reason, nothing written. Writes go through `forTenant()` with `org_id = $1`, so RLS also holds |
| `imports`, `import_rows` tables (step 12) | Import progress and per-row outcome (Neon, forced RLS) | Primary key `(org_id, import_id, row_number)` makes a redelivered message a no-op (at-least-once delivery) |
| Dead-letter consumer (step 12) | Marks a dead message's rows failed so the import still finishes | Same envelope; writes only if the import exists in that company |
| `get_import_status` (step 12, read-only) | At most 5 imports and 20 failed rows | `forTenant()` plus `org_id = $1` and `started_by = <caller>`: only the caller's own imports |
| `start_sales_report` (step 13) | Writes one `sales_reports` row, then starts one Workflow instance whose id is the run id | `forTenant()` for the row; the Workflow params carry `tenantEnvelope(tenant)`; the year is the only input |
| `SalesReportWorkflow` (step 13, `src/report-workflow.ts`) | Reads the year's orders in pages, saves the report, waits for approval, publishes | First step checks the run row exists **in the envelope's company, started by the envelope's user, for that year**, and that the user is still a member; every step reads and writes through `forTenant()` with `org_id = $1` |
| Publish step (step 13) | Sets `published` | Re-reads BOTH roles in D1 right before publishing: the approver must still be an admin of THIS company and the starter still a member; otherwise `refused` with a reason |
| `get_report_status`, `approve_report` (step 13) | Read the run; admin sends the approval event | Both look the run up with `org_id = $1` first; another company's run id is "not found", and the event is never sent to it |
| `sales_reports` table (step 13) | Run status, current step, the finished report (Neon, forced RLS) | Every write is an UPDATE guarded by the status it expects, so a retried step does nothing twice |
| `generate_sales_report` (step 14) | Same `sales_reports` row and Workflow as step 13, for 1 to 36 months | Input is only `from`, `months`, `confirm_large`; the envelope comes from the token |
| `tasks/get`, `tasks/update`, `tasks/cancel` (step 14, `src/tasks.ts`) | Read a run as a task; answer its confirmation form; terminate its Workflow | Each first finds the run with `org_id = $1` (RLS); another company's task id gets exactly the same "Task not found" as a made-up one. Only the starter may answer; only the starter or an admin may cancel |
| Confirmation step (step 14) | Waits for the answer, then continues or cancels | On arrival it re-reads the starter's membership in D1: a user removed while the task waited in `input_required` gets the run cancelled, never continued |
| TaskStatus widget (step 14) | Shows a run's progress and report | Refreshes by calling `get_report_status` through the host with the user's own token; holds no data of its own |
| Prompts | None registered | The suite checks the list is empty |
| Logs | Database and routing errors | Each line starts with `org:<orgId> request:<requestId>`; no rows or SQL are logged |
| `event_outbox` (step 15) | Events written in the same transaction as the order | `org_id` on every row, forced RLS, unique `(org_id, dedup_key)` so a month's threshold fires once per company |
| `events/poll`, `list_recent_events` (step 15) | Read the caller's company's events | No company argument; `org_id = $1` from the token. B polling from cursor `0` sees none of A's events |
| `events/subscribe`, `events/unsubscribe` (step 15) | Webhook subscriptions | Stored in the company's own `CompanyEvents` Durable Object (`org:<orgId>`, from the token). Each records its owner; only the owner can remove it |
| Event queue consumer (step 15, `src/event-delivery.ts`) | Delivers a signed webhook per subscriber | Loads the event with the envelope's `org_id` (a forged envelope finds nothing), asks only that company's object for subscribers, and re-checks each subscriber's membership in D1 right before sending |

## 5. A company's life

- **Created:** on sign-up, Better Auth's organization plugin creates a personal
  company where the user is admin.
- **Invite:** `invite_member` (admin only) writes the invitation through Better
  Auth's database adapter and returns an `accept_url`. The invitee signs in and
  accepts on `/accept-invitation`. Better Auth only lets the signed-in user
  whose email matches the invitation accept it (tested: another user is
  refused).
- **Pick:** a user in two or more companies sees the company picker when they
  connect. The continuation never shows the picker again (`isContinuation`),
  which prevents the picker loop on the deployed server.
- **Remove:** `remove_member` (admin only) previews first, then removes only
  with `confirm: true`. An admin can't remove themselves. The removed person's
  next call is refused (403).
- **Move tier:** `npm run tenant:set -- <org-id> dedicated HYPERDRIVE_ENTERPRISE`.
  It does **not** copy data; seed or migrate the data into the dedicated
  database first.

## 6. Known limits (written down on purpose)

- **Email ownership is not verified.** The server sends no email. An invitation
  is accepted only by a signed-in user whose account email matches it, but
  sign-up does not prove the person owns that email address. Someone who signs
  up first with the invitee's address could accept the invitation. Fix before
  real customers: turn on email verification (Better Auth
  `requireEmailVerification` with an email provider), or use SSO.
- **Single sign-on per company is not built** (the optional part of the step).
- **Rate limits are per user, not per company.** Step 11 allows 20 write calls
  per user per minute. A company with many users is not throttled as a whole;
  a company-wide Durable Object named `org:<orgId>` would be the place for that.
- **Moving a company between tiers is manual** and does not copy data.
- **Imports travel through the chat (step 12).** The CSV is text inside the
  tool call, so it is capped at 100,000 characters and 2,000 rows. Bigger files
  need an upload (for example R2 with a pre-signed URL under `org:<orgId>:`),
  which is not built.
- **A refused company switch clears the session's active company** (Better
  Auth fails closed). A token made right after it names no company and is
  refused; the user picks a company again. This is safe, and it is tested.
- **Vector index and filters (step 8).** With `where org_id = $1` the planner
  uses the primary key and sorts that company's passages exactly (see
  `npm run explain:search`). On a very large shared table an HNSW scan that is
  filtered AFTER the index can return fewer than k rows (pgvector 0.8 adds
  iterative scans for this). It can never return another company's row: RLS
  and the `org_id` filter still apply.
- **Webhook subscriptions live in one object per company (step 15).** It
  holds every member's subscriptions (and their webhook secrets). Each record
  carries its owner, and delivery re-checks the owner's membership, so a
  removed member gets a `terminated` notice and nothing more.
- **Push delivery (`events/stream`) is not built (step 15).** Poll and webhook
  are. A client asking for push gets -32601.
- **No sweeper for stuck events (step 15).** An event whose queue send failed
  waits in the outbox until the next order (or subscribe) publishes again.
  Poll and `list_recent_events` read the outbox directly, so they never miss it;
  only webhooks wait. A cron trigger would close this gap.
- **The owner role** used by migration scripts can bypass RLS in some setups
  (a superuser always can). The Worker never uses it: it connects as
  `stockroom_app`, which has no `BYPASSRLS` (tested).

## 7. Test results

The cross-tenant suite is `test/tenancy/` (run with `npm test`). Company A is
on the **shared** tier; company B is on the **dedicated** tier, and B's rows
exist only in the dedicated database. Every test acts as one company and tries
to reach the other:

| Attack | Result |
|---|---|
| B's queries really go to the dedicated database, A's to the shared one (markers that exist in only one place) | Pass |
| Six read tools, both directions: no marker, company id or email of the other company | Pass |
| Forged cursor and B's customer name in `list_orders`; `create_order` with B's customer | Nothing of B |
| Extra `org_id`, `company`, `user_id` arguments | Ignored; A still gets only A |
| Resources and prompts | None listed; `resources/read` refused |
| KV: a planted `org:<B>:settings` entry; cache cleared on update | A never sees B's entry; next read is fresh |
| Query with its `WHERE` clause removed, as the connector, on **both** tiers | RLS returns only the current company |
| Same question to `search_sales_policy` for A and B (step 8) | A cites its 15% rule, B its 10% rule; B's secret rule never reaches A |
| `nearestPassages` / `nearestProducts` run with RLS **off** | Still only the asking company (the `org_id` filter alone holds) |
| `add_policy_document` by a member, or with prose / duplicate numbers | 403 / clear format error; nothing written |
| `set-active` to B for a user who is not a member | Refused; old token still A only; new token without a company refused |
| Invitation accepted by the wrong signed-in user | Refused |
| Member calls admin tools (settings, invite, remove) | 403 |
| Remove a member, then their next call | 403 |
| Admin of A removes B's member by email | "No member with the email …" |
| Admin removes themselves | Refused |
| Queue message whose envelope names company B for A's import (step 12) | Refused; nothing written in B; B's `get_import_status` shows nothing of A |
| Admin removed, or demoted to member, after the first batch (step 12) | Remaining batches refused; import `refused` with the reason; only the first batch's orders exist |
| Same message delivered twice, or retried half-done (step 12) | No duplicate orders; only the missing rows are written |
| Workflow params with B's envelope and A's run id (step 13) | Run ends `invalid`; A's run unchanged; nothing written in B |
| B calls `get_report_status` / `approve_report` with A's run id (step 13) | "No report run ... in your company"; no event sent |
| Approver demoted, or starter removed, between approval and publish (step 13) | Report `refused` with the reason; never published |
| B calls `tasks/get`, `tasks/update`, `tasks/cancel` with A's task id (step 14) | Same error as a random id; A's task still `input_required`; its Workflow not terminated |
| Starter removed while the task waits in `input_required` (step 14) | Their `tasks/update` is refused; an answer already on its way cancels the task on arrival |
| Another admin of the same company answers the starter's question (step 14) | Refused: only the starter answers |
| Queue message pairing company B's envelope with A's event id (step 15) | `invalid`; nothing sent to anyone |
| A's order event with webhook subscribers in A and B (step 15) | Only A's receiver gets it; B's gets nothing |
| B polls `order.created` from cursor `0`, or replays 60 s of history (step 15) | Empty |
| B unsubscribes A's webhook URL (step 15) | A's subscription still receives events |
| Subscriber removed from the company while an event waits in the queue (step 15) | Only a `terminated` notice with no event data; subscription removed |
| Same event message delivered twice, or retried after one receiver failed (step 15) | Sent once per subscriber; `duplicate` on the second copy |
| Unit tests: `tenantKey`, `tenantObjectName`, `tenantEnvelope`, route memo, frozen context | Pass |

Step 15 run in the sandbox (PostgreSQL 16 with pgvector, two databases), 4 Dec 2026:

- **With the test databases:** 17 files, **224 passed, 1 skipped (225)**.
- **Without a database:** 13 passed and 4 skipped files, **82 passed, 143 skipped (225)**.
- `npm run typecheck`: no errors. `npm run check:queries`: passed.

Your own run on Windows and against Neon goes in NOTES.md.
