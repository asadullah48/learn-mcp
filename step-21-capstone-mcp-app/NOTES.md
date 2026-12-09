Live /mcp URL: https://learn-mcp-step-21.asadullahshafique-mcp.workers.dev/mcp (deployed 9 Dec 2026, version 3cd78890)
Done when: a staff member or manager signs in with their own account, sees only their own company's stock in the chat, raises a purchase order, the manager approves it with a typed word, delivery is confirmed and stock goes up, a weekly CSV count imports with a per-row report, and the KPI dashboard shows the right numbers — with every tenant's data isolated and every step recorded.

# Step 21 notes: Stockroom Inventory

Stockroom Inventory is an inventory and purchasing app for small distributors
and shops. Staff ask Claude or ChatGPT about stock, record sales and receipts,
and raise purchase orders; managers approve them. The right screen (stock
table, reorder form, purchase-order card, KPI dashboard) appears in the chat.

## Agreed design

- **Product and client:** Stockroom Inventory (the README's default product). Real client: Abdul Samad, a customer of my stitching unit who runs his own business. His answers are in CLIENT.md word for word. I am the builder.
- **Roles:** staff = `member`, manager = `admin` (the company owner counts as a manager).
- **Data (Neon, 3NF, forced RLS):** `company_settings`, `suppliers`, `products`, `stock_movements` (append-only; stock on hand is the sum), `purchase_orders`, `purchase_order_lines`, `stock_imports`, `stock_import_rows`.

### Core rows and how each is met

| Core row | How |
|---|---|
| Remote server, good tools | 22 tools on one Worker (`src/server.ts`), with read-only/destructive annotations, Zod 4 inputs and plain-English errors that say what to do next |
| Sign-in, many companies | Better Auth + D1 with the organization plugin; role read from D1 on every request |
| Tenant isolation everywhere | Shared tables + forced RLS; envelopes on every queue message and Workflow run; cross-tenant suite (TENANCY.md) |
| Business data | The 8 tables above, all keyed by `(org_id, ...)` |
| Screens in the chat | 4 React widgets: `list_stock` → stock table, `open_reorder_form` → reorder form, `create/get_purchase_order` → PO card, `get_inventory_dashboard` → KPI dashboard |
| Safe against attack | SECURITY.md: 14 risks, each with a test; typed confirmations for approve, reject and remove member |
| Proven and observable | Vitest in the Workers runtime, 27-prompt eval, audit lines and spans (OBSERVABILITY.md) |
| Production | Its own Worker, D1, Hyperdrive, queue and Workflow; CI file in `.github/workflows/ci.yml` |
| A price | Below, and in CLIENT.md |

### Extras chosen

**1. Multi-step job with waiting: purchase-order approval (Cloudflare Workflows).**
- Need: an order needs a manager's yes before money is committed, then the team waits days for the goods and needs chasing when they are late.
- Why simpler isn't enough: a status column alone can't wait 7 days, time out, or record reminders on a schedule without a cron job and hand-written retry logic. A Workflow sleeps for free while it waits, retries each step, and keeps every step's result if the Worker restarts.
- What it does: create (staff or manager) → wait up to 7 days for approve/reject (manager, typed word) → wait for `confirm_delivery`, recording a reminder every `delivery_reminder_days` (default 3) → after 5 reminders the order expires. Receiving adds every line to stock once.
- Authority at run time: the decider must be a manager when the step runs, the receiver must still be a member, and an order whose creator left is cancelled.
- Running cost: not priced yet. A small business makes a few orders a day, so only a handful of Workflow steps per order.

**2. Background work: CSV stock count (Cloudflare Queues).**
- Need: once a month the team counts the shelves and wants to type or paste the count, not record 300 adjustments by hand.
- Why simpler isn't enough: doing 2,000 rows inside one tool call risks the request time limit and fails as a whole; a queue splits it into batches of 50, retries a failed batch, and a dead-letter consumer marks rows that never worked, so the import always finishes with a per-row report.
- What it does: `import_stock_count` (managers) checks the header and sizes, queues the batches and answers at once; each counted product becomes exactly the counted number (a `count` movement with the difference). Unknown SKUs and bad numbers fail only their own row.
- Authority at run time: before each batch the consumer re-reads the starter's role; a demoted or removed manager stops the import with a reason.
- Running cost: not priced yet. One queue message per 50 rows, so a weekly count is a few messages.

### Extras left out

- Reference data and prompts: the tools already return the catalog; prompts are rarely used now (AGENTS.md).
- Company SSO: small distributors sign in with email; nobody asked for it.
- Enterprise tier: no customer needs a separate database yet (TENANCY.md says how to add it).
- Search by meaning: the product doesn't answer questions from documents.
- Workers KV cache: settings are one small row read in the same transaction; a cache would add staleness for no gain.
- Skills: the reorder form already does the weekly review with suggested quantities.
- Durable Objects: no draft built over several messages; the reorder form holds the draft in the widget.
- Tasks: no long job the user needs to track besides orders, and orders have their own status tool.
- Events: clients don't support them widely yet, and the dashboard shows overdue orders.
- Self-serve billing and directory listing: left out. The client does not pay for the app yet, and step 20 already showed Stripe (in test mode only).

### Honest gaps against the brief

- The brief says the order "is sent" and the app "sends reminders". This app sends nothing outside: reminders are recorded on the order and shown in `list_purchase_orders` and the dashboard. Emailing the supplier would need a real sending address (a later extra).
- No per-user rate limit (no Durable Objects in this product).

## Architecture

See ARCHITECTURE.md (layers, rules, Mermaid diagram), TENANCY.md, SECURITY.md and OBSERVABILITY.md.

```mermaid
flowchart LR
  U[Staff or manager in Claude / ChatGPT] -->|OAuth| W[Worker learn-mcp-step-21 /mcp]
  W --> D1[(D1: users, companies, roles)]
  W --> N[(Neon via Hyperdrive: inventory, forced RLS)]
  W -->|import_stock_count| Q[[Queue: stock counts + DLQ]] --> N
  W -->|create / approve / confirm| F[[Workflow: purchase order]] --> N
  W --> UI[4 widgets: stock table, reorder form, PO card, KPI dashboard]
```

## Setup for a new client

1. Create a new Neon project for step 21 and use its root (production) branch, not a child branch: on the Free plan a child branch can be given an expiry date and is deleted with its data when it expires, but the root branch is not. Before migrating, check that the branch page shows no expiry. Then run `npm run role:create`, then `npm run migrate`.
2. Create the D1 database `learn-mcp-step-21-auth`, the Hyperdrive config (caching off), the queues `learn-mcp-step-21-stock-counts` and `-dlq`; put their ids in `wrangler.jsonc`.
3. `wrangler secret put BETTER_AUTH_SECRET` and `CONFIRM_HMAC_KEY` (new values).
4. `npm run deploy`, then the client's owner signs up and gets their org id from `list_my_companies`.
5. Optional demo data: `npm run seed:demo -- <org-id>` (the client's 11 items and his 3 suppliers; 6 are low or out). Prices, levels and opening stock are example numbers until he gives real ones.
6. The owner invites staff with `invite_member`.

## Deployed resources (9 Dec 2026)

Cloudflare (same account as steps 17 to 20): Worker `learn-mcp-step-21`; D1 `learn-mcp-step-21-auth` (auth migration applied); Hyperdrive `learn-mcp-step-21` (query caching off); queues `learn-mcp-step-21-stock-counts` and `learn-mcp-step-21-stock-counts-dlq`; Workflow `learn-mcp-step-21-purchase-orders`. Secrets pushed with `wrangler secret bulk` (production values are different from `.dev.vars`).
Neon: new project `stockroom-inventory`, root (production) branch, no expiry. Migrations 0001 and 0002 applied; `stockroom_app` role made with `npm run role:create` (no BYPASSRLS).
Checked after deploy: `/mcp` answers 401 without a token, and OAuth discovery answers 200.

My company is seeded with demo data (`npm run seed:demo`): Abdul Samad's 11 items and his 3 suppliers. Prices, reorder levels and opening stock are example numbers until he gives real ones.

## Test counts

Exact numbers only, from real runs.

| Suite | With the database | Without the database | Where and when |
|---|---|---|---|
| All tests (`npm test`) | **93 passed (93)**, 0 failed, on a fresh database (local Postgres 16) | **62 passed, 31 skipped (93)**, 0 failed | With DB: Claude's cloud sandbox, 9 Dec 2026. Without DB: my Windows PC, 9 Dec 2026 |
| `npm run typecheck`, query-scope check, architecture check | | all clean | my PC, 9 Dec 2026 |
| Eval prompt check (`npm run evals -- --offline`) | | passes: 27 prompts, 22 tools, 4 widgets | cloud sandbox, 9 Dec 2026 |
| 27-prompt eval against the live server (`npm run evals`) | **not run** | n/a | see below |

I did not run the database tests on my PC, because I don't want to run them against the production database and I had no separate test database for step 21 yet.

Without the database, one test failed once in four runs in the sandbox and passed on the other three. I did not find the cause.

## Evaluation (27 prompts)

`evals/prompts.json`. `npm run evals -- --offline` checks the prompts; `npm run evals` asks Claude through the Claude API's MCP connector against the deployed server and writes `evals/results.md`.

On 9 Dec 2026 I tried the live run with an eval account (`evals-step21b@example.com`, its own company, seeded with the demo data). The first try stopped with HTTP 400 because the script's own `tools/list` request was missing the `Mcp-Method` header and `_meta` that the 2026-07-28 spec requires; I fixed `scripts/evals.mjs`. The second try did not reach my server: all 27 prompts were refused by the Anthropic API because my API credit balance was too low. So there are **no live eval results** for this step.

Also on the live server: an earlier account `evals-step21@example.com` exists from a first sign-up attempt that did not finish. It is not used.

Manual passes, done by me:

| Client | Prompts tried | Right tool | Right screen | Notes |
|---|---|---|---|---|
| Claude | "list my companies", "show me our stock" | yes (`list_my_companies`, `list_stock`) | yes, the stock table | `claude.png` |
| ChatGPT | "use the step 21 connector, give me the inventory dashboard" | yes (`get_inventory_dashboard`) | yes, the KPI dashboard | `chatgpt.png`, 9 Dec 2026. The first two tries failed on ChatGPT's side ("This model isn't available", then a usage limit); after ChatGPT switched model it worked |

## Screenshots

`claude.png`: my Claude screenshot of `list_stock` showing the stock table with Abdul Samad's 11 items (5 low, 1 out).
`chatgpt.png`: my ChatGPT screenshot of `get_inventory_dashboard` showing the KPI dashboard (stock value PKR 82,450, 5 low, 1 out) for the same company. Both clients show the same data.

## Acceptance tests

The 5 acceptance tests in CLIENT.md are a DRAFT that Abdul Samad still has to confirm and run. He has not run them yet, so none is marked passed.

## Demo script (three minutes)

1. (0:00) "Show me our stock" → stock table; point out low and out.
2. (0:30) "Help me reorder what's low" → reorder form; create an order for black thread cones (THR-BLK).
3. (1:00) As a staff member, try to approve → refused (403). As the manager, "approve PO-0001" → type APPROVE.
4. (1:40) "The goods for PO-0001 have arrived" → PO card shows received; stock table shows the new level.
5. (2:00) "Show the stock history of black thread" → in and out movements, newest first.
6. (2:15) Paste `samples/weekly-count-demo.csv` (fits the demo data) → "did my stock count finish?" → 4 done, 2 failed with reasons (unknown SKU, not a whole number).
7. (2:40) "Give me the inventory dashboard" → KPI dashboard. Close: one sentence on tenant isolation.

Demo video link: not recorded yet (I will add the link here).

## Price (proposed, check before sending)

- Running costs per month: Cloudflare Workers Paid plan, US$5/month per account (includes 10 million requests, 30 million CPU-ms, and the D1 / queues / Hyperdrive allowances we use), shared across all my clients. Neon Free plan, US$0 for now (100 CU-hours and 1 GB per project); move a client to Neon Launch (pay-as-you-go, roughly US$15/month for a small database) only when they outgrow Free.
- Suggested price: US$29/month per company, same as step 20's Pro plan. A small shop already pays more than this in staff hours for stock registers and chasing orders, so the price is compared with people's time, not with software.
- US$29 is the app on its own; PKR 15,000 a month (below) is the service where I run it for them.

## Required reading (you write this paragraph)

Read [Sell the work, not the software](https://agentfactory.panaversity.org/from-skills-to-income/sell-the-work-not-the-software/)
and the three pages after it. Which service would you sell first, to whom, and at what price per result?

My paragraph:
The article says an AI-native services company sells finished work, not tools: accounting software for $50 a month versus keeping the customer's books for $500 a month. The customer compares finished work with what they pay people today, so the price competes with their operations and payroll budget, not their software budget. The service I would sell first is inventory keeping for small distributors like Abdul Samad: my app takes the weekly count, raises purchase orders, and tracks approvals and late deliveries, and I sell the result — records that match the shelves every month and no fast-moving item going out of stock — for PKR 15,000 (about US$50) per month per shop. That is less than a part-time helper, and the client pays for the outcome, not the tool.

## Project defence (capstone, up to ten minutes)

It works, one tool end to end, one tenant-isolation decision, one change you made. Defence video link: not recorded yet (I will add the link here).

## To learn later

Honest note: the code in this step was drafted by AI (Claude). I review each change before I commit it.
I have not yet studied every part in depth. Before my defence I will study:

- How Cloudflare Workflows really persist state between steps, and how sleep, timeouts and retries are billed.
- How forced row-level security works in Postgres/Neon: the policies themselves, and the app role created without BYPASSRLS.
- Better Auth's organization plugin: how sessions and roles are stored in D1 and read on every request.
- The queue batching and dead-letter flow: batches of 50, retries, and what the DLQ consumer does with a poisoned batch.
- The eval harness (`scripts/evals.mjs`): why the 2026-07-28 spec needs the `Mcp-Method` header and `_meta` on `tools/list`.

## Reflection

Three lines in your own words (this section stays last):

- What I learned: I can ship a real multi-tenant app — sign-in, four chat widgets, a workflow that waits days for approval, and a queue that imports a stock-count CSV in batches — and explain how tenant isolation is enforced, not just that it exists.
- What was hard, and how I got past it: the live eval died with HTTP 400 because the new spec requires a header my script did not send; I read the error, added the header, and moved on. The remaining blocker is my low Anthropic API credit, so I checked the main screens by hand in Claude and ChatGPT instead of the 27-prompt eval.
- What I will learn next on my own: the five parts listed above, before my defence, so I can answer questions on them in my own words.
