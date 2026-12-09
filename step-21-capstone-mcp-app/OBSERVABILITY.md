# OBSERVABILITY.md: Stockroom Inventory (step 21)

Where to look when something is slow or fails in production.

## 1. Cloudflare settings (`wrangler.jsonc`)

Workers Logs and Traces are on and kept (`persist: true`), and
`redact_query_string` is on, so OAuth codes in URLs are never stored.

## 2. What the server logs (one JSON line each)

Nothing logged contains SQL text, tool arguments or results, product or
supplier names, emails, tokens or secrets.

| `type` | From | Fields |
|---|---|---|
| `audit` | `src/security/audit.ts`, every tool call | `at`, `org`, `user`, `role` (read from D1 now), `request`, `tool`, `outcome` (`ok`, `error`, `input_required`, `refused`, `threw`), `ms`, `errorType` |
| `span` | `src/observability.ts` | `span`, `request`, `org`, `ms`, `ok`, `errorType`, plus the extras below |
| `http` | `src/observability.ts`, every `/mcp` call | `request`, `method`, `path`, `status`, `ms` |

| `span` | Where | Measures |
|---|---|---|
| `db.transaction` | `src/db.ts` | one Neon transaction (begin, set the company, queries, commit) |
| `queue.import_send` | `src/imports.ts` | sending a stock count's batches, `{ batches }` |
| `queue.import_consume` | `src/imports.ts` | one batch in the consumer |
| `queue.batch` | `src/worker.ts` | one `queue()` call, `{ queue, count }` |
| `workflow.start` | `src/purchase-orders.ts` | starting one purchase-order Workflow |
| `workflow.event` | `src/purchase-orders.ts` | sending a decision or delivery event to a run |

Workflow steps also log a `console.warn` line with `org:<id> request:<id> po:<ref>`
when they ignore an event (decider not a manager now, receiver removed).

## 3. When something breaks

1. **A tool call fails or is slow.** Filter `type = "audit" AND tool = "<name>"`, take its `request`, then filter `request = "<id>"` to see its spans and their `ms`.
2. **Database errors.** Filter `span = "db.transaction" AND ok = false` and read `errorType`. Check Hyperdrive caching is off and the Neon branch is awake (and not expired: use a branch with no expiry).
3. **A stock count never finishes.** Call `get_stock_count_status`. Then check the queue `learn-mcp-step-21-stock-counts` and its `-dlq` in the Cloudflare dashboard. A batch that failed every retry is marked failed by the dead-letter consumer, so the import still finishes.
4. **A purchase order seems stuck.** Call `get_purchase_order`: `pending_approval` waits up to 7 days for a manager; `approved` waits for `confirm_delivery` and records a reminder every `delivery_reminder_days`. In the dashboard, open Workflows, `learn-mcp-step-21-purchase-orders`, and find the instance by the order's run id (`purchase_orders.run_id`).
5. **An approval "didn't work".** Look for the `decision ignored` warning: the person was no longer a manager when the Workflow applied it. That is on purpose.
