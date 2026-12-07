# ARCHITECTURE.md: Stockroom sales server (step 17)

Structural boundaries enforced across `src/` and `widgets/`. Automated verification runs in `scripts/check-architecture.sh`, alongside `scripts/check-query-scope.mjs` and the cross-tenant Vitest suite.

## 1. Layer map

```text
HTTP / Queue / Workflow entrypoints (src/index.ts -> src/worker.ts, src/report-workflow.ts)
  ├── Identity & D1 role check (src/auth.ts, src/identity.ts)
  ├── Per-request TenantContext & envelopes (src/tenant.ts, src/background.ts)
  ├── Security gates: scopes, audit, sealed confirmation, untrusted marking (src/security/*)
  ├── MCP registration: tools, resources, prompts, skills, tasks, events (src/server.ts, src/widgets.ts, src/skills.ts, src/tasks.ts, src/events-extension.ts)
  ├── Domain modules (src/sales.ts, src/policies.ts, src/playbook.ts, src/imports.ts, src/reports.ts, src/events.ts, src/event-delivery.ts, src/settings.ts, src/members.ts, src/embed.ts, src/user-state-client.ts)
  └── Data & Observability boundary (src/db.ts, src/observability.ts)
```

## 2. Enforceable boundaries

| # | Boundary | Allowed files | Enforced by `check-architecture.sh` |
|---|---|---|---|
| **R1** | Runtime `"pg"` imports, raw transactions (`begin` / `commit` / `rollback`), `set_config('app.tenant_id', ...)`, and `HYPERDRIVE` routing | `src/db.ts` only (`import type { Client } from "pg"` allowed in domain SQL modules receiving `db` from `forTenant()`) | Yes |
| **R2** | MCP surface (`server.ts`, `widgets.ts`) and browser widgets (`widgets/`) never import `"pg"` (even as types) or `"cloudflare:workers"` in `widgets/` | Domain modules under `src/` (not `server.ts`, `widgets.ts`, or `widgets/`) | Yes |
| **R3** | KV keys and Durable Object lookups use verified tenant helpers (`tenantKey`, `tenantObjectName`) | `SETTINGS_KV` in `src/settings.ts`; `USER_STATE` in `src/user-state-client.ts`; `COMPANY_EVENTS` in `src/event-delivery.ts` | Yes |
| **R4** | No MCP tool input schema accepts `orgId`, `userId`, `org_id`, or `user_id` | `src/tenant.ts` and `src/identity.ts` derive tenant identity from the verified token only | Yes |
| **R5** | Secret env vars never read outside auth/confirmation boundaries | `BETTER_AUTH_SECRET` in `src/auth.ts` (+ `src/env.d.ts`); `CONFIRM_HMAC_KEY` in `src/server.ts` (+ `src/env.d.ts`) | Yes |
| **R6** | Widgets render untrusted strings safely via React (no `dangerouslySetInnerHTML`) | `widgets/` | Yes |

## 3. Governance rule

Any change to a boundary above requires an explicit architecture review decision. **Never change a rule in `ARCHITECTURE.md` / `scripts/check-architecture.sh` and the application code it governs in the same commit.**
