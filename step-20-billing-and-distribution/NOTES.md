Live /mcp URL: https://learn-mcp-step-20.asadullahshafique-mcp.workers.dev/mcp (deployed 8 Dec 2026; Neon stockroom-2 production branch)
Done when an admin can upgrade through Stripe test checkout, both Claude and ChatGPT show the active plan, and canceled plans stop queued work when it next tries to write.

# Step 20 notes

## Run, test, deploy

Run these inside `step-20-billing-and-distribution/`:

```
npm install
npm run dev
npm test
npm run deploy   (only after you approve it)
```

## What is here (built 8 Dec 2026, from a copy of step 19)

- `db/migrations/0014_billing.sql`: `plans` (Free 1,000 / Pro 20,000 / Team 100,000 tool calls a month; US$0 / 29 / 99) and `company_billing` (one row per company, forced row-level security).
- `src/company-billing.ts`: the `CompanyBilling` Durable Object, one per company, named `org:<orgId>:billing` from the verified token. It holds the plan and this month's count; calls are counted one at a time, so simultaneous calls can't pass the limit.
- `src/billing.ts`: `PLANS`, `meterEveryTool` (every tool call is counted BEFORE it runs, except `get_my_plan` and `upgrade_plan`; if the counter can't be reached the call is refused) and the Stripe webhook handler.
- `src/stripe.ts`: the Checkout link (plain fetch, no SDK) and webhook signature check (HMAC-SHA256, constant time, 5-minute limit). The company in the Checkout metadata comes from the tenant context, never from tool input.
- `POST /stripe/webhook` (`src/worker.ts`): 401 for a bad signature, 503 when `STRIPE_WEBHOOK_SECRET` is missing. A replayed event or an old event arriving late changes nothing. It re-checks the company exists in D1, runs as `service:stripe-webhook` in the audit log, and writes the Neon copy after the reply. `/billing/done` and `/billing/cancelled` are the pages Stripe returns the user to.
- `get_my_plan` (read-only) with the new `my-plan` widget: plan, usage bar and the plans above. Its Upgrade button only asks the assistant to run `upgrade_plan`; it holds no payment link.
- `upgrade_plan` (admin only, 403 for members): see "The three changes" below. It answers "billing is not configured yet" while the Stripe keys are missing.
- `DISTRIBUTION.md`: directory checklist, privacy policy and terms drafts, reviewer test account plan, screenshots, and what is still missing.
- `DISTRIBUTION_CHANNEL = "chatgpt_directory"` turns off upgrades in the chat (for a ChatGPT listing); the limits still apply.

## The three changes I asked for (8 Dec 2026)

1. **compatibility_date 2026-12-08: not done.** With 2026-12-08 the tests could not start at all: the Workers runtime on this PC (workerd 1.20261127) supports dates up to 2026-12-04, and the newest published one (1.20261207) does not support today either. So `wrangler.jsonc` stays at **2026-12-04**, with a comment saying why. Change it to 2026-12-08 once a runtime that supports it is installed.
2. **URL-mode elicitation: done.** `upgrade_plan` uses `confirmByUrl` (`src/security/confirm-tool.ts`). In a client that supports URL elicitation, the first call returns `input_required` with the Stripe Checkout URL and a requestState sealed by the step 16 codec: bound to the company and user, with the tool, a hash of the arguments, the purpose `url-elicitation`, and a 5-minute expiry. In a client without it, the two-call fallback asks the user to type the plan name, and the second call returns the Checkout link as a plain link. **Tried in a real client on 8 Dec 2026 (Claude, live server):** Claude showed the URL-mode prompt ("wants to open a URL", checkout.stripe.com, Open link / I'm done, continue / Decline); I paid on Stripe's test-mode Checkout with card 4242; Stripe's webhook reached the server, and the Neon record (`company_billing`) shows the company on `pro`, `active`, with a Stripe customer, at 16:08 UTC. The two-call fallback was not needed in Claude. The same day in ChatGPT (custom MCP server, same account): `get_my_plan` rendered the plan widget showing Pro, active, 0 / 20,000, so the plan the Claude upgrade set is the one ChatGPT sees. Checkout was not tried from ChatGPT.
3. **Neon branch: decided at deploy time, nothing created now.** Before deploying, check the free branch slots in Neon project `stockroom-2`. If one is free, create `step-20` from `step-19` and run `npm run migrate:all`. If not, reuse `step-19`'s branch and write that here. Migration 0014 only adds two new tables, so step 19's code keeps working on it, but its branch would then not be step 19's schema exactly. Which one I used: **neither. At deploy (8 Dec 2026) I chose the `production` branch of `stockroom-2`** (endpoint `ep-dark-brook-biimaba5`), because branches on the free plan expire after at most 30 days and a live server must not lose its database (the step-10 to step-15 branches had already expired). Production was empty, so Claude created the `stockroom_enterprise` database and the `stockroom_app` role (by SQL, no BYPASSRLS), applied migrations 0001 to 0014 to both databases, and created two Hyperdrive configs with query caching off (`learn-mcp-step-20-shared`, `learn-mcp-step-20-enterprise`). No other step uses this branch.

Deployed resources (Cloudflare): Worker `learn-mcp-step-20`; D1 `learn-mcp-step-20-auth` (auth migration applied); KV `learn-mcp-step-20-settings`; queues `learn-mcp-step-20-order-imports`, `-order-imports-dlq`, `-events`, `-events-dlq`; Workflow `learn-mcp-step-20-sales-report`. Secrets set from `.dev.vars`: `BETTER_AUTH_SECRET`, `CONFIRM_HMAC_KEY`, `STRIPE_SECRET_KEY` (test mode), `STRIPE_PRICE_PRO`, `STRIPE_PRICE_TEAM`. `STRIPE_WEBHOOK_SECRET` was set later the same evening, after I created the Stripe test-mode webhook endpoint (`/stripe/webhook`, events `checkout.session.completed` and `customer.subscription.deleted`); since then an unsigned or wrongly signed request gets 401 (before that: 503). Checked after deploy: `/mcp` answers 401 with `WWW-Authenticate`, and OAuth discovery answers 200.

## Test counts

Exact numbers only, from real runs. "Not run yet" means exactly that.

| Suite | With the database connected | Without the database |
|-------|-----------------------------|----------------------|
| All tests | 23 files passed (23); **295 passed, 1 skipped (296)**, 0 failed. Test database: Neon `stockroom-2` branch `test-db` (shared + dedicated `stockroom_enterprise`). Windows, 2 workers, 1,223 s, 8 Dec 2026. The 1 skip is the "database not connected" test, which only runs without a database. Retrieval at or above baseline; query-scope and architecture checks passed | 19 files passed, 4 skipped; **147 passed, 149 skipped (296)**, 0 failed (Windows, 2 workers, 8 Dec 2026) |
| Billing tests (`test/billing.test.ts`) | passed (part of the full run above; 0 failed) | **12 passed (12)**; none of them need the database |
| `npm run typecheck`, query-scope check, architecture check | | all clean |

The billing tests cover the six required cases (limit reached means refused; one company's usage never counts for another; bad signature gets 401; a replayed event changes nothing; a member can't upgrade (403); the Checkout link carries only the caller's company), plus simultaneous calls at the limit, an old event arriving late, unknown company or missing metadata, a new month resetting the count, the signature window, and the migration's plans matching the code.

How these were run: the "without the database" run was made first, with `.env` loading turned off, while the old test branch's password no longer worked. Then the four `TEST_*` lines in `.env` were pointed at the `test-db` branch (with the `stockroom_app` role and the `stockroom_enterprise` database created there), and plain `npm test -- --maxWorkers=2` ran everything. Note: `test-db` expires after 30 days (the most Neon's free plan allows), so recreate it before testing again after that.

**A cancellation stops queued work (added 8 Dec 2026, my choice: check only).** Queued import batches (`processImportMessage`) and report runs (`checkRun`) call `overPlanReason` in `src/billing.ts` right before they write: if the company is over its CURRENT plan's monthly limit, the work stops through the existing "refused" path with a clear reason. A cancellation moves the company to Free (1,000 calls), so work queued under Pro stops. Checking never counts: the tool call that started the work was already counted. Two tests in `test/billing.test.ts` (with the database): a Pro company at 5,000 calls starts an import or a report, the cancel webhook arrives, the next batch / the run is refused and nothing more is written. Rerun after the change: billing, imports, reports and tenancy tests **6 files, 75 passed (75)**, 0 failed, with the test database (613 s); typecheck, query-scope and architecture checks clean. The full suite was not rerun.

Not covered yet: a `check-architecture.sh` rule that keeps `COMPANY_BILLING` inside `src/billing.ts`. Add that rule in a separate change.

## Screenshots

Save real screenshots in this folder as `step-20-billing-and-distribution/claude.png` and
`step-20-billing-and-distribution/chatgpt.png`, showing a usage limit being reached and get_my_plan after a test-mode upgrade. Crop out anything private. Claude
never creates or edits these.

Saved 8 Dec 2026, at my request, from my own real screenshots (Claude only stacked them, nothing was drawn or changed):
`claude.png` = four of my Claude screenshots top to bottom: get_my_plan on Free, the URL-mode prompt to open Stripe Checkout, the test-mode Checkout page, get_my_plan on Pro. `chatgpt.png` = my ChatGPT screenshot of get_my_plan on Pro. Not shown yet: a usage limit being reached (on the live server that needs 1,000 calls on a Free company; the billing test covers it).

## To learn later

Honest note: the code in this step was drafted by AI (Claude). I review each change before I commit it.
I have not yet studied every part in depth. Before my defence I will study:

- How Stripe webhooks are verified: the HMAC-SHA256 signature over the raw body, the 5-minute window, and why the check must be constant time.
- Why the usage counter lives in a Durable Object (one per company) and how that stops two simultaneous calls from both passing the limit.
- How URL-mode elicitation works: the `input_required` reply, the sealed requestState from step 16, and the two-call fallback for clients without it.
- Idempotency in the webhook: how a replayed or late event is detected so it changes nothing.
- Stripe subscriptions beyond Checkout: renewals, failed payments and proration, which this step does not handle yet.

## Reflection

Three lines in your own words (this section stays last):

- What I learned: charging for an MCP server is more than a payment link: every tool call is counted before it runs, the plan comes from a signed Stripe webhook (never from the chat), and a cancellation also stops background work that was queued under the old plan.
- What was hard, and how I got past it: today's compatibility_date was rejected because the Workers runtime on my PC only supported dates up to 2026-12-04, so I kept 2026-12-04 with a comment explaining why. Free Neon branches also expire after 30 days, so I deployed on the production branch so the live server would not lose its database.
- What I will learn next on my own: the Stripe and elicitation topics listed above, and a real usage-limit test on the live server, which so far only the automated billing test covers.
