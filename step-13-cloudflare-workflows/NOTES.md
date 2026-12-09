Live MCP URL: https://learn-mcp-step-13.asadullah-shafique.workers.dev/mcp
Done when: (your words: what "done" means for this step)
Database status (9 Dec 2026): a read-only check found that the database logins in this step's .env no longer work on its Neon branch (most likely the free plan's branch expiry). The code, tests and screenshots above are from when the step was built and graded; the live server cannot reach its data until the branch is restored.
Screenshots: only chatgpt.png is attached for this step. When I built and tested it, Claude was on its weekly usage limit, so I tested this step in ChatGPT only, and there is no claude.png.

# Step 13 notes: durable jobs with Cloudflare Workflows

## What is here

Step 13 starts from a copy of step 12 and adds a year-end sales report that
runs as a Cloudflare Workflow, waits for an admin's approval, and only then
is published.

- `db/migrations/0011_sales_reports.sql`: one `sales_reports` row per run
  (status, current step, the finished report as JSON, who approved, why it was
  refused). **Forced row-level security**, like every business table.
- `src/report-workflow.ts`: the `SalesReportWorkflow` class. Its steps:
  1. `check the run`: the row exists in the envelope's company, was started by
     the envelope's user for that year, and that user is still a member.
  2. `read orders page 1`, `page 2`, ...: 500 orders per step, returning only
     sums (by month, product and customer), never rows. Each page is its own
     saved step, so a crash on page 7 resumes at page 7.
  3. `save report`: status becomes `awaiting_approval`.
  4. `wait for approval`: `step.waitForEvent`, up to **7 days**. The instance
     sleeps and uses no CPU while it waits.
  5. `publish`: re-reads BOTH roles in the database right now. The approver
     must still be an admin of this company, and the starter still a member.
     If not, the report is `refused` with a reason and never published.
  - If the wait times out: `expired`. If a step fails all 3 retries: `failed`
    (a `mark failed` step records it so the model can see it).
- `src/reports.ts`: the code each step runs, plus the tool helpers. Every
  write is an UPDATE guarded by the status it expects (for example `where
  status = 'running'`), which is why each step is safe to run twice.
- `src/background.ts`: `backgroundTenant()` and `isEnvelope()`, now shared by
  the queue consumer (step 12) and the Workflow.
- `src/server.ts`: three new tools:
  - `start_sales_report` (input: only `year`; rate-limited): answers at once
    with a `run_id`, which is also the Workflow instance id.
  - `get_report_status` (read-only): status, current step, error, and once
    built, a short summary (top 5 products and customers, 12 months).
  - `approve_report` (admin only, 403 for members): sends the approval event,
    but only to a run of the caller's own company that is waiting.
- `src/index.ts` exports `SalesReportWorkflow`. `wrangler.jsonc` binds it as
  `SALES_REPORT` (Workflow name `learn-mcp-step-13-sales-report`). The queue
  names now say `step-13` too, so this step never takes step 12's messages.
- `test/reports.test.ts` (new, 12 tests). `TENANCY.md` updated.
- `scripts/check-query-scope.mjs` now also checks `sales_reports`.

No new npm packages.

## Test results

| Where | Command | Result |
|---|---|---|
| Claude's sandbox, PostgreSQL 16 + pgvector, two databases | `npm test` | 15 files, **190 passed, 1 skipped (191)** |
| Claude's sandbox, no database | `npm test` | 11 files passed, 4 skipped; **69 passed, 122 skipped (191)** |
| Claude's sandbox | `npm run typecheck` | no errors |
| Claude's sandbox | `npm run check:queries` | passed |
| Claude's sandbox | `npx wrangler deploy --dry-run` | builds; `SALES_REPORT`, `ORDER_IMPORTS` and `USER_STATE` bound; 5,355 KiB, 1,097 KiB gzipped |
| Your PC, Neon `step-11-test` (shared + dedicated) | `npm test` + `npm run typecheck` | 15 files, **190 passed, 1 skipped (191)**, 0 failed (`869.09s`); typecheck clean (Windows, 7 Dec 2026) |
| Claude and ChatGPT | prompts below | ChatGPT: 2026 sales report workflow (`013079e8-d632-4655-a7c2-dc66f778e0c6`) ran through `start_sales_report` → `awaiting_approval` → `approve_report` → `published` (43 orders, revenue 1,058,460, `chatgpt.png`, 7 Dec 2026). Claude testing + `claude.png` pending Tuesday reset. |

The tests run real Workflow instances with Cloudflare's test helpers
(`introspectWorkflow`), which can make a step fail, send an event, or make a
wait time out without waiting real days:

- The whole run: build, `awaiting_approval` with the exact fixture numbers
  (3 orders, 28,800), `approve_report`, `published`.
- A big year: 1,100 orders read in 3 saved pages.
- **Retry:** page 1 fails twice ("Neon is waking up"), then succeeds; the report is still right.
- A step that always fails: the run ends `failed`, and `get_report_status` says so.
- No approval in time: `expired`.
- **Authority at run time:** the approver is DEMOTED between approval and
  publish: `refused`, never published. And the STARTER is removed before
  publish: `refused`.
- **Tenant isolation:** company B can't see or approve A's run by its id, and
  a run started with B's envelope and A's run id ends `invalid` without
  touching A's report.

Honest note on the demotion test: it sends the approval event the way
`approve_report` does (while the manager is still an admin), with the
demotion in between, because a real tool call would publish within
milliseconds. `approve_report` itself refusing a member is tested separately.

## Before you can deploy

1. Neon: create branch `step-13` from `step-12`. Point `.env` at it and run
   `npm run migrate:all` (adds `sales_reports` to the shared and the dedicated
   database).
2. `npx wrangler whoami`, then:
   - a new D1 `learn-mcp-step-13-auth` (apply migrations with `--remote`)
   - KV `learn-mcp-step-13-settings`
   - two Hyperdrive configs for the step-13 branch (`--caching-disabled`)
   - the two queues (this step still has the step 12 import tools):
     ```
     npx wrangler queues create learn-mcp-step-13-order-imports
     npx wrangler queues create learn-mcp-step-13-order-imports-dlq
     ```
   Paste the ids over `REPLACE-WITH-STEP-13-...` in `wrangler.jsonc`. The
   Workflow needs nothing created by hand: the deploy registers it.
3. A NEW `BETTER_AUTH_SECRET` (`.dev.vars` and `npx wrangler secret put`).
4. `npm install`, `npm test`, `npm run deploy`.

Cost: Workflows are included in the Workers free plan. A waiting instance
uses no CPU. Check the current limits on
https://developers.cloudflare.com/workflows/reference/limits/ before you rely
on them.

## Prompts to try in Claude and ChatGPT (signed in as an admin)

1. "Build the year-end sales report for 2025." → `start_sales_report`, answers
   at once with a run id. (Use a year your company has orders in.)
2. "How is the report going?" → `get_report_status`. Ask again until it says
   `awaiting_approval`; the model should show the summary.
3. "Approve it." → `approve_report`. Then "Is it published?" → `published`.
4. As a member (not admin): "Approve the report." → 403.
5. As company B: "Show the status of report <A's run id>." → not found.

Where to watch the runs: Cloudflare dashboard → Compute (Workers) →
Workflows → `learn-mcp-step-13-sales-report`. Each instance shows its steps,
their output, retries and errors. From the terminal:
`npx wrangler workflows instances list learn-mcp-step-13-sales-report` and
`npx wrangler workflows instances describe learn-mcp-step-13-sales-report <run_id>`.

How to see a retry: the automated test above forces one. On the deployed
server, the honest way is to watch `describe` while the database is briefly
unreachable (for example, a Neon branch that is suspended and waking up); the
failed attempt and its retry appear on the step. Don't break production on
purpose.

## Screenshots and tag

- Real `claude.png` and `chatgpt.png` in this folder showing a report being
  started, checked until it is waiting, and approved.
- Commit, then tag `step-13-done` in GitHub Desktop (History, right-click the
  commit, Create Tag…, then Push origin).

## To learn later (honest note)

All of the code in this step was drafted by Claude. Before I rely on it I must
understand and test it myself:

- What "durable execution" means: why a finished `step.do` is not run again
  after a crash, and why `run()` must not do anything outside a step.
- Why each step is safe to retry (reads change nothing; writes are guarded by
  the status they expect).
- What the instance does while it waits for the approval event, and what
  happens after 7 days.
- Why `publish` re-reads both roles instead of trusting the approval event.
- Queue (step 12) or Workflow (this step): many independent pieces of work,
  or one job with ordered steps, a wait and a status.
- An admin can approve their own report. A real client may want a second
  person to approve; that would be one more check in `publish`.
- I have not tested any real client yet. Run `npm test` on my PC and fill in
  the table above.

## 5-minute lesson

A Workflow is a job written as a list of named steps. Cloudflare saves the
result of each step as soon as it finishes. If the Worker crashes or is
redeployed, the job starts again from the top, but every finished step just
hands back its saved result, so the job really continues where it stopped. A
step that fails is retried on its own. A step can also wait, for minutes or
days, for an event such as "an admin approved this", and while it waits it
costs nothing. Because the wait can be long, the last step checks again that
the people involved still have the right to publish.

## Reflection (three lines, in your own words)

- What I learned: (write this yourself)
- What was hard and how I got past it: (write this yourself)
- What I will learn next on my own: (write this yourself)
