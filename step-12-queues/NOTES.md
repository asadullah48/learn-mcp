Live MCP URL: https://learn-mcp-step-12.asadullah-shafique.workers.dev/mcp
Done when: an admin can queue a CSV import, check its status, save valid rows once, and see clear failures for bad rows, with retry and tenant-access tests passing.
Database status (9 Dec 2026): a read-only check found that the database logins in this step's .env no longer work on its Neon branch (most likely the free plan's branch expiry). The code, tests and screenshots above are from when the step was built and graded; the live server cannot reach its data until the branch is restored.
Screenshots: only chatgpt.png is attached for this step. When I built and tested it, Claude was on its weekly usage limit, so I tested this step in ChatGPT only, and there is no claude.png.

# Step 12 notes: background imports with Queues

## What is here

Step 12 starts from a copy of step 11 and adds a bulk order import that runs
in the background through Cloudflare Queues.

- `db/migrations/0010_imports.sql`: two new tables, both with **forced
  row-level security**:
  - `imports`: one row per import (who started it, status `running`,
    `finished` or `refused`, total rows, rows done, rows failed, the reason if
    refused).
  - `import_rows`: one row per CSV row, keyed by `(org_id, import_id,
    row_number)`. This key is what makes the consumer **idempotent**: a row that
    is already recorded is never written again.
- `src/imports.ts`:
  - `readImportCsv()`: checks the header `order_date,customer,city,product,quantity`,
    at most 100,000 characters and 2,000 rows, with clear errors.
  - `rowProblem()`: checks one row (a real date, a whole quantity from 1 to
    10,000, names not empty).
  - `startImport()`: saves the `imports` row, then sends batches of **50 rows**
    to the queue. Every message carries the step 7 tenant envelope (`orgId`,
    `userId`, `requestId`).
  - `processImportMessage()`: the consumer. For each message it:
    1. reads the company and user only from the envelope;
    2. checks the import exists in THAT company and was started by THAT user;
    3. re-reads the user's role in the database right before writing; if the
       user was removed or is no longer an admin, it marks the import
       `refused` with the reason and writes nothing;
    4. writes each row in its own savepoint with the same `createOrder()` as
       `create_order` (order ref `IMP-<first 8 of import id>-<row>`). A data
       problem (unknown customer or product) marks just that row failed, with
       the reason. A database problem throws, so the queue retries the message.
  - `processDeadLetter()`: after 4 failed tries a message lands in the
    dead-letter queue; this marks its rows failed so the import still finishes.
  - `importStatus()`: at most 5 imports and 20 failed rows, so the answer stays small.
- `src/identity.ts`: `currentRole(env, orgId, userId)` is now its own function,
  used by sign-in AND by the consumer.
- `src/worker.ts`: the `queue()` handler acks each handled message, or retries
  it after 10, 20, 40 ... seconds (at most 300).
- `src/server.ts`: two new tools:
  - `bulk_import_orders` (admin only, rate-limited like every write tool):
    answers at once with the import id, rows and batches.
  - `get_import_status` (read-only): the caller's own imports only.
- `wrangler.jsonc`: the `ORDER_IMPORTS` producer binding, and two consumers
  (`learn-mcp-step-12-order-imports`: batch of 5 messages, 5-second wait,
  3 retries, then the dead-letter queue `learn-mcp-step-12-order-imports-dlq`).
- `samples/orders-import-sample.csv`: 12 rows to try, with 4 bad ones (below).
- `test/imports.test.ts` (new, 16 tests). `TENANCY.md` updated.
- `scripts/check-query-scope.mjs` now also checks `imports` and `import_rows`.

No new npm packages.

## Test results

| Where | Command | Result |
|---|---|---|
| Claude's sandbox, PostgreSQL 16 + pgvector, two databases | `npm test` | 14 files, **178 passed, 1 skipped (179)** |
| Claude's sandbox, no database | `npm test` | 10 files passed, 4 skipped; **65 passed, 114 skipped (179)** |
| Claude's sandbox | `npm run typecheck` | no errors |
| Claude's sandbox | `npm run check:queries` | passed |
| Claude's sandbox | `npx wrangler deploy --dry-run` | builds; `ORDER_IMPORTS` and `USER_STATE` bound; 5,334 KiB, 1,091 KiB gzipped |
| Your PC, Neon `step-11-test` (shared + dedicated) | `npm test` + `npm run typecheck` | 14 files, **178 passed, 1 skipped (179)**, 0 failed (`685.78s`); typecheck clean (Windows, 6 Dec 2026) |
| Claude and ChatGPT | prompts below | ChatGPT: imported 12-row sample CSV (`dddb2b78-efbd-4c13-935b-ec6ea38b28a3`) → **8 done, 4 failed** with exact row 9–12 reasons (`chatgpt.png`, 7 Dec 2026). Claude testing + `claude.png` pending Tuesday weekly limit reset. |

The tests catch the messages the tool sends, then run the consumer on those
exact messages, so these cases are proven, not hoped for:

- A 58-row import (2 batches): good rows become orders, bad rows are reported with reasons, the import finishes.
- The same message delivered twice: no duplicate orders.
- A half-done message retried after a crash: only the missing rows are written.
- **Authority at run time:** the admin is REMOVED after batch 1, and later DEMOTED in a second test: the remaining batches are refused, the import says why, and nothing more is written.
- **Tenant isolation:** a message whose envelope names company B for A's import writes nothing; B's `get_import_status` never shows A's import.
- The dead-letter consumer marks the rows failed, so the import still finishes.
- The Worker's `queue()` acks handled messages and retries on a database error.

A bug the tests found: `2026-04-31` passed the first date check (JavaScript
quietly rolls it over to 1 May), then Postgres refused it, so the whole
message would have been retried. The check now round-trips the date.

## Before you can deploy

1. Neon: create branch `step-12` from `step-10` (step 11 shares `step-10`). Point `.env` at it and run `npm run migrate:all` (adds
   `imports` and `import_rows` to the shared and the dedicated database).
2. `npx wrangler whoami`, then:
   - a new D1 `learn-mcp-step-12-auth` (apply migrations with `--remote`)
   - KV `learn-mcp-step-12-settings`
   - two Hyperdrive configs for the step-12 branch (`--caching-disabled`)
   - the two queues:
     ```
     npx wrangler queues create learn-mcp-step-12-order-imports
     npx wrangler queues create learn-mcp-step-12-order-imports-dlq
     ```
   Paste the ids over `REPLACE-WITH-STEP-12-...` in `wrangler.jsonc`. Queues
   are bound by name, so they need no id.
3. A NEW `BETTER_AUTH_SECRET` (`.dev.vars` and `npx wrangler secret put`).
4. `npm install`, `npm test`, `npm run deploy`.

## Sample CSV and prompts (Claude and ChatGPT)

`samples/orders-import-sample.csv` uses the demo company's real names, so the
good rows work after `npm run seed:mine` copied the demo data into your company.
It has 12 rows; 4 are bad on purpose:

| Row | Problem | Where it is caught |
|---|---|---|
| 9 | `2026-02-30` is not a real date | before the database |
| 10 | customer `Moon Traders` does not exist | in the database (`createOrder`) |
| 11 | product `Golden Stapler` does not exist | in the database |
| 12 | quantity `0` | before the database |

Prompts, signed in as an admin:

1. Paste the CSV and say: "Import these orders." → `bulk_import_orders`
   answers at once with an import id.
2. "How is my import going?" → `get_import_status`. Ask again until it says
   finished: **8 done, 4 failed**, with a reason for each failed row.
3. "Show my latest orders." → the new `IMP-...` orders.
4. As a member (not admin): "Import these orders." → 403.
5. Run the same import twice: the second is a NEW import (new id), so its rows
   are new orders too. Idempotency protects a retried MESSAGE, not a user who
   sends the file twice. (Worth thinking about; see below.)

Where to see the queues: Cloudflare dashboard → Storage & Databases → Queues →
`learn-mcp-step-12-order-imports` (messages, backlog, consumer errors) and
`learn-mcp-step-12-order-imports-dlq` (should stay empty unless something
keeps failing). Live logs: Workers & Pages → `learn-mcp-step-12` → Logs; each
consumer line starts with `org:<orgId> request:<requestId>`.

## Looking ahead: file uploads

Here the CSV travels as text inside the tool call, so it passes through the
model's context and must stay small (100,000 characters). MCP's File Uploads
extension is an experimental draft (November 2026): the server gives the client
an upload target, usually a pre-signed URL, and the file goes straight there.
On Cloudflare that would be an R2 bucket, with each object key starting
`org:<orgId>:` so one company can never read another's file. Not built in this step.

## Screenshots and tag

- Real `claude.png` and `chatgpt.png` in this folder showing an import being
  started and its status, including the failed rows.
- Commit, then tag `step-12-done` in GitHub Desktop (History, right-click the
  commit, Create Tag…, then Push origin).

## To learn later (honest note)

All of the code in this step was drafted by Claude. Before I rely on it I must
understand and test it myself:

- What "at least once" means, and why the `(org_id, import_id, row_number)` key
  makes a second delivery harmless.
- Why the consumer re-reads the role from the database instead of trusting the
  envelope, and what would go wrong if it trusted the role from the start.
- When a row is marked failed (bad data) and when the whole message is retried
  (database trouble), and what the dead-letter queue is for.
- Why the same file sent twice makes two imports, and how I could stop that
  (for example a hash of the CSV per company, refused if seen in the last hour).
- Queue or Workflow: why many independent batches suit a queue, and what step
  13 does differently.
- ChatGPT imported the sample CSV; Claude has not been checked yet. After
  Tuesday's limit reset, test Claude and add its screenshot.

## 5-minute lesson

A queue is a to-do list between two parts of the same Worker. The tool writes
the to-do items (batches of 50 rows) and answers right away. A moment later
the Worker picks them up in groups and does the work. If it fails, the queue
tries again later; after 4 tries the item goes to a "dead letter" queue so it
isn't lost. Because an item can arrive twice, every write checks "did I already
do this row?" first. And because the work runs later, it checks again that the
person who started it is still allowed to.

## Reflection (three lines, in your own words)

- What I learned: A queue lets the tool return while the import continues, and an at-least-once delivery can safely be repeated when each row is keyed by company, import and row number.
- What was hard and how I got past it: I needed to separate a bad CSV row from a database failure. The sample import and its status made the row-level failures clear, while the tests check retries.
- What I will learn next on my own: I want to learn how to monitor and safely recover failed queue messages from the dead-letter queue.
