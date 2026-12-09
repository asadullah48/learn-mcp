Live MCP URL: https://learn-mcp-step-14.asadullah-shafique.workers.dev/mcp
Done when: (your words: what "done" means for this step)
Database status (9 Dec 2026): a read-only check found that the database logins in this step's .env no longer work on its Neon branch (most likely the free plan's branch expiry). The code, tests and screenshots above are from when the step was built and graded; the live server cannot reach its data until the branch is restored.
Screenshots: only chatgpt.png is attached for this step. When I built and tested it, Claude was on its weekly usage limit, so I tested this step in ChatGPT only, and there is no claude.png.

# Step 14 notes: long-running work with MCP Tasks

## What is here

Step 14 starts from a copy of step 13. The step 13 report Workflow gets a
standard MCP face, the Tasks extension (`io.modelcontextprotocol/tasks`).
The step 13 tools stay as the fallback.

- `src/tasks.ts`: the Tasks extension, served by hand with the SDK's
  `setRequestHandler` (the server SDK 2.4.0 has no Tasks helper; the
  `@modelcontextprotocol/ext-tasks` package is for clients). It handles:
  - `tasks/get`: maps the run to a task. `running` → `working`,
    `awaiting_confirmation` → `input_required` (with the form),
    report built → `completed` (the report is the `result`), `cancelled` →
    `cancelled`, and anything that stopped early → `failed` with the reason.
  - `tasks/update`: the user's answer to the form. Only the person who
    started the task may answer. The SDK lifts `inputResponses` into
    `ctx.mcpReq.inputResponses`, so the handler reads it from there.
  - `tasks/cancel`: terminates the Workflow instance and marks the run
    cancelled. Only the starter or an admin may cancel.
  - It advertises the extension, so `server/discover` lists it.
  - **A task id IS the Workflow instance id (the run id).** Every method
    first finds the run in the caller's company. Another company's task id
    gets exactly the same "Task not found" answer as a made-up id.
- `src/server.ts`: a new tool `generate_sales_report` (input: `from` as
  YYYY-MM, `months` 1 to 36, and `confirm_large`).
  - A client that says it supports Tasks (in the request's `_meta`) gets
    `{ resultType: "task", taskId, status: "working", ... }` at once.
  - A client without Tasks gets a `run_id` for `get_report_status`.
  - **Over 12 months:** with Tasks, the run counts the orders and the task
    goes to `input_required` with a form ("This sales report covers 18
    months from 2025-07 (3 orders)... Build it?"). The Workflow waits with
    `step.waitForEvent` for up to 1 day. Without Tasks, the tool answers with
    the size and nothing starts; the model must ask the user and call again
    with `confirm_large: true` (the plain two-call fallback).
  - `get_report_status` now shows a **TaskStatus widget**.
- `src/report-workflow.ts`: two new steps for long periods, `ask to confirm`
  and `check confirmation`. When the answer arrives, `check confirmation`
  re-reads the starter's membership: if they were **removed while the task
  waited**, the run is cancelled with a clear reason. It is also cancelled if
  the user says no or nobody answers within a day.
- `src/reports.ts`: report periods (1 to 36 months instead of one calendar
  year), the task mapping, cancel, and the confirmation helpers.
- `db/migrations/0012_report_periods.sql`: `period_start`, `period_months`,
  `period_orders`, and the states `awaiting_confirmation` and `cancelled`.
  It also fills in the period for step 13's existing runs. Row-level security
  is lifted for that one UPDATE, inside the migration's transaction, and
  forced again straight after. The data-matrix test checks it is forced.
- `widgets/task-status/`: the TaskStatus widget. It shows the stages and a
  progress bar, refreshes itself every 3 seconds while the report is being
  built (at most about 2 minutes, then there is a Refresh button), and then
  shows the report.
- `test/tasks.test.ts` (new, 13 tests). `test/mcp-client.ts` now sends the
  `Mcp-Name` header for `taskId` and lets a test add `_meta`.

No new npm packages.

## Test results

| Where | Command | Result |
|---|---|---|
| Claude's sandbox, PostgreSQL 16 + pgvector, two databases | `npm test` | 16 files, **204 passed, 1 skipped (205)** |
| Claude's sandbox, no database | `npm test` | 12 files passed, 4 skipped; **74 passed, 131 skipped (205)** |
| Claude's sandbox | `npm run typecheck` | no errors |
| Claude's sandbox | `npm run check:queries` | passed |
| Claude's sandbox | `npx wrangler deploy --dry-run` | builds; 5,825 KiB, 1,229 KiB gzipped (the fourth widget adds about 450 KB) |
| Your PC, Neon `step-11-test` (shared + dedicated) | `npm test` + `npm run typecheck` | 16 files, **204 passed, 1 skipped (205)**, 0 failed (`1153.98s`); typecheck clean (Windows, 7 Dec 2026) |
| Claude and ChatGPT | prompts below | ChatGPT: ran 2026 (43 orders, 1,058,460) and 18-month from `2025-07` (48 orders, 1,148,170, published) via `generate_sales_report` + `approve_report`, and rendered the TaskStatus widget (`chatgpt.png`, 7 Dec 2026). Claude testing + `claude.png` pending Tuesday reset. |

What the new tests prove (real Workflow runs, with Cloudflare's test helpers):

- A task handle comes back at once; `tasks/get` goes to `completed` with the report (3 orders, 28,800).
- An 18-month report waits in `input_required` with the form; `tasks/update` "yes" continues it; the report covers 18 months.
- Saying no, or no answer within a day: `cancelled`.
- **Authority at run time:** the user is removed while the task waits in
  `input_required`. Their own `tasks/update` is refused, and an answer that
  was already on its way cancels the task on arrival instead of continuing it.
- Only the starter can answer, not even another admin of the same company.
- **Cancel:** `tasks/cancel` terminates the Workflow run (the engine says
  `terminated`), and a cancelled task can't be cancelled again.
- **Tenant isolation:** company B's `tasks/get`, `tasks/update` and
  `tasks/cancel` on A's task id give the same error as a random id, and A's
  task and Workflow are untouched.
- Fallback without Tasks: a long period asks first and starts nothing; with
  `confirm_large: true` it runs without waiting.

## Client support (fill in on the day you test)

From the step README (4 Dec 2026): Tasks is generally available in Claude and
Claude Code for Pro, Max and Ultra plans, and still rolling out to Team and
Enterprise. Check https://modelcontextprotocol.io/extensions/client-matrix
for ChatGPT on the day you test, and write what you saw here: ChatGPT rendered the `TaskStatus` widget from `get_report_status` and completed the 18-month confirmation via the tool fallback (`confirm_large: true`), rather than showing a native Tasks progress bar (`claude.png` / Claude Tasks test pending Tuesday reset).

How to tell which path a client used: with Tasks, the client shows a running
task (or calls `tasks/get`). Without Tasks, the model calls `get_report_status`,
and the TaskStatus widget appears.

## Before you can deploy

1. Neon: create branch `step-14` from `step-13` (see the branch note below).
   Point `.env` at it and run `npm run migrate:all` (applies `0012`).
2. `npx wrangler whoami`, then a new D1 `learn-mcp-step-14-auth` (apply
   migrations with `--remote`), KV `learn-mcp-step-14-settings`, two
   Hyperdrive configs for the step-14 branch (`--caching-disabled`), and the
   queues `learn-mcp-step-14-order-imports` and
   `learn-mcp-step-14-order-imports-dlq`. Paste the ids over
   `REPLACE-WITH-STEP-14-...` in `wrangler.jsonc`. The Workflow
   `learn-mcp-step-14-sales-report` is registered by the deploy.
3. A NEW `BETTER_AUTH_SECRET` (`.dev.vars` and `npx wrangler secret put`).
4. `npm install`, `npm test`, `npm run deploy`.

Neon branches (decided 4 Dec 2026): step 14 gets its own `step-14` branch
from `step-13`. It must NOT reuse `step-13`: migration `0012` makes
`period_start` and `period_months` required, and step 13's code inserts
report rows without them, so step 13's live server would fail to start
reports. (An earlier version of this note wrongly said sharing was fine.)
The full plan: step 9 reuses `step-08`, step 11 reuses `step-10`, so steps
10, 12, 13, 14 and 15 each have their own branch, 10 of 10 in all.

## Prompts to try in Claude and ChatGPT (signed in as an admin)

1. "Generate a sales report for 2026." → a task (or a run id), then the report.
2. "Generate a sales report from 2025-07 for 18 months." → with Tasks, a
   confirmation form appears; press confirm. Without Tasks, the model asks
   you and then calls again with `confirm_large: true`.
3. Start another long report and say "cancel it" (or press the client's
   cancel) → the task shows cancelled; in Cloudflare the run shows terminated.
4. "Show the report status." → the TaskStatus widget, refreshing until done.
5. "Approve it." → `approve_report`, then published.

Where to watch: Cloudflare dashboard → Workflows →
`learn-mcp-step-14-sales-report` (a cancelled task's instance shows
`terminated`).

## Screenshots and tag

- Real `claude.png` and `chatgpt.png` in this folder showing a report task
  running and finishing (or the TaskStatus widget and a note on client
  support if a client doesn't run tasks yet).
- Commit, then tag `step-14-done` in GitHub Desktop (History, right-click the
  commit, Create Tag…, then Push origin).

## To learn later (honest note)

All of the code in this step was drafted by Claude. Before I rely on it I must
understand and test it myself:

- The task lifecycle (working, input_required, completed, failed, cancelled)
  and how each one maps to a run's status here.
- Why a task id can be the Workflow instance id, and why the server still
  looks it up in my company first.
- Why `tasks/update` reads `ctx.mcpReq.inputResponses` and not the params.
- What happens to the Workflow while it waits for the confirmation, and why
  the answer is checked again when it arrives.
- The fallback: how a client without Tasks still gets the same report.
- The Tasks wire format came from the `@modelcontextprotocol/ext-tasks`
  0.2.3 schemas (I could not open the spec page from Claude's sandbox). Check
  it against https://modelcontextprotocol.io/extensions/tasks/overview.
- I have not tested any real client yet. Run `npm test` on my PC and fill in
  the table above.

## 5-minute lesson

Some tool calls take minutes. With the Tasks extension, the server answers
such a call at once with a task id instead of the result. The client asks
`tasks/get` now and then: still working, needs your answer, done (here is the
result), failed or cancelled. Here the task id is simply the id of the
Workflow run from step 13, so any copy of the Worker can answer. When a
report is very long, the task stops and asks the user to confirm with a small
form; the answer comes back with `tasks/update`. Clients without Tasks still
use the plain start and status tools.

## Reflection (three lines, in your own words)

- What I learned: (write this yourself)
- What was hard and how I got past it: (write this yourself)
- What I will learn next on my own: (write this yourself)
