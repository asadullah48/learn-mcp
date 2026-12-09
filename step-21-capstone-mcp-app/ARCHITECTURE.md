# ARCHITECTURE.md: Stockroom Inventory (step 21)

The boundaries of this server. `scripts/check-architecture.sh` checks each
one on every `npm test` and fails the run if a change crosses one. It sits
beside `scripts/check-query-scope.mjs` (every business query names `org_id`)
and the cross-tenant tests in `test/tenancy/`.

## 1. Layers

```text
Entry points      src/index.ts -> src/worker.ts (HTTP /mcp, sign-in pages, queue consumers)
                  src/po-workflow.ts (the purchase-order Workflow)
Identity          src/auth.ts (Better Auth on D1), src/identity.ts (token -> user, company, CURRENT role)
Tenant            src/tenant.ts (one frozen TenantContext per request), src/background.ts (envelopes for queue and Workflow)
Security gates    src/security/* (scopes, audit lines, sealed confirmations, untrusted-text marking)
MCP surface       src/server.ts (22 tools), src/widgets.ts (4 ui:// widgets)
Domain            src/inventory.ts, src/purchase-orders.ts, src/imports.ts, src/settings.ts, src/members.ts
Data + telemetry  src/db.ts (the only place that opens a transaction), src/observability.ts
```

```mermaid
flowchart LR
  C[Claude / ChatGPT] -->|OAuth token| W[/mcp in src/worker.ts/]
  W --> I[identity.ts: role read from D1 now]
  I --> T[tenant.ts: TenantContext]
  T --> S[server.ts tools]
  S --> D[domain modules]
  D --> DB[(db.ts forTenant -> Hyperdrive -> Neon, forced RLS)]
  S -->|import_stock_count| Q[[Queue: stock counts]] --> QC[imports.ts consumer: re-checks role] --> DB
  S -->|create / approve / confirm| WF[[Workflow: purchase order]] --> WS[purchase-orders.ts steps: re-check role] --> DB
```

## 2. Rules the check enforces

| # | Rule | Allowed where |
|---|---|---|
| R1 | Runtime `pg` imports, `begin`/`commit`/`rollback` and `set_config('app.tenant_id', ...)` | `src/db.ts` only (`import type { Client }` is fine in domain modules that receive `db` from `forTenant`) |
| R2 | The MCP surface and the widgets never import `pg`; widgets never import `src/` or `cloudflare:workers` | n/a |
| R3 | `STOCK_COUNTS.send*` only in `src/imports.ts`; `PO_WORKFLOW.create/get` only in `src/purchase-orders.ts` (the modules that build the tenant envelope) | those two files |
| R4 | No tool input schema has `orgId`, `userId`, `org_id` or `user_id` | n/a (the company comes from the token) |
| R5 | `BETTER_AUTH_SECRET` read only in `src/auth.ts`; `CONFIRM_HMAC_KEY` only in `src/server.ts` | those files (+ `src/env.d.ts` types) |
| R6 | No `dangerouslySetInnerHTML` in widgets (names from users are shown as text) | n/a |

## 3. What the check can't see

Dynamic property names, a SQL query that forgets `org_id` (that is what
`check-query-scope.mjs` and forced RLS are for), and a background step that
forgets to re-check the role (that is what `test/purchase-orders.test.ts` and
`test/imports.test.ts` prove).

## 4. Governance

Never change a rule here or in `check-architecture.sh` in the same commit as
the code it governs. Change the rule first, on its own, with the reason.
