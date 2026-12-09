# OBSERVABILITY.md: Stockroom sales server (step 17)

Where to look when something is slow, failing, or behaves unexpectedly in production.

## 1. Cloudflare configuration (`wrangler.jsonc`)

```jsonc
"observability": {
  "enabled": true,
  "redact_query_string": true,
  "logs": { "enabled": true, "invocation_logs": true, "persist": true },
  "traces": { "enabled": true, "persist": true }
}
```

- **Workers Logs** collects invocation summaries and every single-line JSON record written to `console.log` / `console.error`.
- **Workers Traces** records request spans across HTTP entrypoints, Queues, Workflows, Durable Objects, and subrequests.
- **`redact_query_string: true`** prevents OAuth query parameters (authorization codes, PKCE state) from being persisted in request URL logs.

## 2. Structured log schemas

Every structured line emits single-line JSON and **never** logs SQL text, tool arguments, tool outputs, customer names, emails, secrets, tokens, or `CONFIRM_HMAC_KEY` / `BETTER_AUTH_SECRET`.

### Tool audit lines (`src/security/audit.ts`, `"type": "audit"`)

| Field | Meaning |
|---|---|
| `at` | UTC ISO-8601 timestamp when the tool call started |
| `org` | Verified company `orgId` (never from tool input) |
| `user` | Verified `userId` |
| `role` | Current D1 role (`admin` or `member`) on this request |
| `request` | Cloudflare `cf-ray` header or generated UUID (`requestId`) |
| `tool` | Registered MCP tool name |
| `outcome` | `"ok"`, `"error"`, `"input_required"`, `"refused"`, or `"threw"` |
| `ms` | Wall-clock duration in milliseconds |
| `errorType` | Present when `outcome === "threw"`: Error class name (no message payload) |

### Custom dependency spans (`src/observability.ts`, `"type": "span"`)

| `span` | Emitted by | What it measures |
|---|---|---|
| `db.lookup_route` | `src/db.ts` | Shared vs dedicated DB route lookup per request |
| `db.transaction` | `src/db.ts` | Full Neon transaction (`begin` + `set_config` + queries + `commit`) with `{ tier }` |
| `ai.embed` | `src/embed.ts` | Workers AI `@cf/baai/bge-m3` batch embedding call with `{ batchSize }` |
| `queue.import_send` | `src/imports.ts` | `ORDER_IMPORTS.sendBatch` enqueue with `{ batches }` |
| `queue.import_consume` | `src/imports.ts` | Consumer handling of one CSV import batch |
| `queue.event_send` | `src/event-delivery.ts` | `EVENTS.sendBatch` enqueue with `{ count }` |
| `webhook.deliver` | `src/event-delivery.ts` | Signed outbound webhook POST to a subscriber |
| `queue.batch` | `src/worker.ts` | Full Worker `queue()` batch handler with `{ queue, count }` |

### HTTP summaries (`src/observability.ts`, `"type": "http"`)

Emitted once per `/mcp` HTTP call (`request`, `method`, `path`, `status`, `ms`). Query strings, headers, and bearer tokens are never recorded.

## 3. Where to look when something breaks

1. **Client reports a failing or slow tool call**
   - Filter Workers Logs by `type = "audit" AND tool = "<name>"` (and `org = "<orgId>"` if known).
   - Grab `request` (`requestId`) from that line and filter `request = "<requestId>"` to see every child `db.lookup_route`, `db.transaction`, `ai.embed`, or `queue.*` span with its `ms`, `ok`, and `errorType`.
2. **Database timeouts or route misconfiguration**
   - Filter `type = "span" AND span = "db.transaction" AND ok = false`. Check `errorType` (`DatabaseNotConfigured`, `TenantRouteError`, or Postgres `error`) and verify Hyperdrive caching is off (`caching.disabled: true`) and Neon compute health in Neon Console.
3. **Background import stuck or partially failed**
   - Call `get_import_status` for the row-level error summary, or filter Workers Logs for `span = "queue.import_consume" AND request = "<requestId>"`. Check Cloudflare Queues dashboard for depth in `learn-mcp-step-17-order-imports` and `learn-mcp-step-17-order-imports-dlq`.
4. **Report Workflow stuck in running or awaiting approval**
   - Check `get_report_status` (`status` / `current_step`) and inspect the Workflow instance in Cloudflare Dashboard -> Workflows -> `learn-mcp-step-17-sales-report`.
5. **Webhooks not arriving**
   - Check `list_recent_events` to verify the `event_outbox` row exists, then filter Workers Logs for `span = "webhook.deliver"` and check `learn-mcp-step-17-events-dlq`. Subscriptions that fail 12 consecutive deliveries are auto-removed.
6. **Metrics dashboard**
   - Check Cloudflare Dashboard -> Workers & Pages -> `learn-mcp-step-17` -> Metrics for invocations, CPU time p50/p99, 5xx errors, Durable Object SQLite latency, and Queue backlog.
