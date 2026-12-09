# SECURITY.md: Stockroom sales server (step 16)

The threat model for the server in this folder, each risk with its fix, and
the test that proves it. A risk is "Proven" only when a named test passes.
Test counts and where they ran are in `NOTES.md`.

## 1. What we protect (assets)

- Business rows in Neon (orders, customers, products, reports, events), per company (`org_id`), under forced row-level security
- Sign-in data in D1 (users, sessions, companies, members and roles, OAuth clients and consents)
- Per-company state: settings (KV), playbooks and skills, drafts and rate limits (`UserState` Durable Object), webhook subscriptions (`CompanyEvents` Durable Object)
- Background work: import batches (queue), report runs (Workflow), events (outbox and queue)
- Secrets: `BETTER_AUTH_SECRET`, `CONFIRM_HMAC_KEY`, Hyperdrive connection strings, webhook signing secrets
- The audit log

## 2. Who might attack (attackers)

| Attacker | What they have |
|---|---|
| A signed-in user of company A | A valid token for A; wants B's data, or to act in B |
| A member acting above their role | A valid token; wants admin actions (remove members, change settings) |
| A removed or demoted user | An unexpired token, or a job they started before losing the right |
| An outsider who writes data | Text in a CSV import (customer or product names), a display name, an event payload, a webhook receiver |
| A token thief | A token issued for ANOTHER server, or an expired one |
| A malicious client | Can change anything it sends back: `requestState`, confirmation tokens, arguments |
| Anyone on the internet | Can send large, malformed or many requests to `/mcp` |

## 3. Entry points

- `/mcp`: 29 tools (all registered in `src/server.ts`), resources (widgets `ui://`, skills), Tasks methods (`tasks/get`, `tasks/update`, `tasks/cancel`), Events methods (`events/list`, `events/poll`, `events/subscribe`, `events/unsubscribe`), and multi-round-trip retries (`inputResponses`, `requestState`)
- `/api/auth/*`: Better Auth (sign-in, OAuth authorize, consent, token, client registration, organizations)
- Sign-in pages: `/sign-in`, `/select-company`, `/consent`, `/accept-invitation`
- Queue consumers: order imports, its dead-letter queue, events
- The report Workflow (waits for confirmation and approval events)
- Outbound: webhook deliveries to subscriber URLs

## 4. Top risks, ranked, with fix and proof

Tests are in `test/`. "sec" = `test/security.test.ts`, "conf" = `test/confirmation.test.ts`.

| # | Risk | Fix | Test that proves it | Status |
|---|------|-----|---------------------|--------|
| R1 | A user of another company replays a confirmation (elicitation `requestState` or two-call token) | `createRequestStateCodec` with `bind` = company and user from the verified token (`src/security/confirmation.ts`) | sec: "a requestState replayed by an admin of ANOTHER company is refused", "a confirmation token replayed by an admin of another company is refused"; conf: "refuses a confirmation replayed by a user from another company", "refuses the same user id acting in another company" | Proven |
| R2 | The client edits the confirmation (later expiry, other arguments) | HMAC over the whole envelope; the SDK's `requestState.verify` hook runs before any handler and answers -32602 | sec: "an edited requestState is refused before the tool runs"; conf: "refuses a body edited by the client", "refuses an edited signature", "refuses a token sealed with another key" | Proven |
| R3 | A confirmation for one action is used for another (other member, other tool) | Tool name and SHA-256 of the arguments in the signed payload, checked against the current call | sec: "state for removing one member can't be reused to remove another", "a token for one member can't remove another"; conf: "refuses changed arguments", "refuses a different tool" | Proven |
| R4 | An old confirmation is accepted much later | 5-minute expiry in the codec | sec: "a garbage or expired token is refused"; conf: "refuses an expired confirmation" | Proven |
| R5 | The SAME user reuses their own confirmation within 5 minutes | Not fixed: the state is stateless. Both guarded actions are idempotent (removing a removed member or clearing an empty draft changes nothing more) | none | Open (known limit). Fix later: store used nonces in the user's Durable Object |
| R6 | A token for another server, from another issuer, or expired, is accepted | `verifyBearerToken` checks issuer `<origin>/api/auth`, audience `<origin>/mcp` and expiry (`src/identity.ts`); the user token is never passed on to another service | sec: "refuses a token our server signed but for ANOTHER audience", "refuses a token from another issuer", "refuses an expired token"; auth.test.ts: forged token, not a JWT, session token | Proven |
| R7 | Outsider-written text (an imported customer name) instructs the model to write | Read tools never write; results with outsider text say it is untrusted (`src/security/untrusted.ts`); every destructive tool still needs the user's own typed word; widgets render text with React (escaped, no `dangerouslySetInnerHTML`) | sec: "reading the injected name returns it as data, flagged untrusted, and causes no write", "the destructive tools still demand the user's own typed confirmation" | Proven (with the test database) |
| R8 | A removed or demoted user's background job still acts | Every consumer and Workflow step re-checks `currentRole()` in D1 right before each write (steps 12 to 15) | imports.test.ts: removed and demoted mid-import; reports.test.ts: approver demoted, starter removed before publish; tasks.test.ts: removed while waiting; events.test.ts: subscriber removed | Proven (carried from steps 12 to 15) |
| R9 | Secrets appear in logs, errors or tool results | Errors are fixed short messages; the codec's reason codes never include the state; the token is never logged | sec: "no tool result, error or log line contains the HMAC key or the auth secret" | Proven |
| R10 | Oversized or malformed input | Zod 4 schemas with lengths, formats and enums on every tool | sec: "oversized or malformed input is refused by the schema before any tool code runs" | Proven |
| R11 | Cross-tenant: guessed ids, injected company names, shared caches | No tool takes a company or user id; forced RLS per transaction; tenant-prefixed keys and object names; `cacheScope: "private"` on per-company skills | tenancy/cross-tenant.test.ts, tenant-isolation.test.ts, tenancy/search.test.ts, user-state.test.ts ("takes no object name, company or user id"), skills.test.ts | Proven (carried from steps 7 to 15) |
| R12 | Nobody can tell who did what | One audit JSON line per tool call: company, user, role, request, tool, outcome, duration. Never arguments or results (`src/security/audit.ts`) | sec: "writes one audit line per tool call ... and never the arguments" | Proven |
| R13 | A client acts beyond what the user granted it | OAuth scopes per tool: `sales:read` for read-only tools, `sales:write` for the rest, with `requireScopes` (`src/security/scopes.ts`). The admin role is still checked in the database | sec: "a read-only token can read but every write tool is refused with insufficient_scope", "a token with neither sales scope can't call any tool", "the 401 challenge names the scopes to ask for" | Proven in tests; not yet tried with real Claude and ChatGPT |
| R14 | One user floods write tools and runs up cost | 20 write calls per minute per user, counted in their own Durable Object (step 11). Asking for a confirmation takes no token | user-state.test.ts: "allows exactly 20 truly simultaneous write calls", "the 21th write call in a minute is refused" | Proven (carried from step 11) |
| R15 | A webhook URL points inside Cloudflare or at a private address (SSRF) | URL checks at subscribe time and before every delivery (`src/webhook.ts`) | events.test.ts: 15 unsafe URL cases | Proven (carried from step 15) |

### What `requireScopes` checks, and what it leaves to us

It checks only that the token's scopes contain the scope the tool names.
`worker.ts` fills those scopes from the VERIFIED token. It knows nothing about
roles. "Only an admin may remove members" stays our own check, against D1, on
every request. A scope says what the client may do for the user; the role says
what the user may do in this company. Both must allow it.

### What the codec binds (`createRequestStateCodec`)

- `bind`: `org:<orgId>` + NUL + `user:<userId>`, from the tenant context. Stored only as an HMAC tag, so the token does not show the ids (test: "the token carries no raw company or user id").
- Signed payload (readable by the client, not changeable): purpose, tool, argument hash, the word to type.
- Expiry: 300 seconds.
- Without `CONFIRM_HMAC_KEY` (or with one under 32 bytes) the destructive tools refuse and every echoed state is refused: fail closed.

## 5. Destructive tools and how they confirm

| Tool | The user types | Elicitation (form) | Two-call fallback |
|---|---|---|---|
| `remove_member` | the member's email | yes | `confirmationToken` + `confirmWord` |
| `clear_draft` | `CLEAR` | yes | `confirmationToken` + `confirmWord` |

The form never asks for a password, token or payment details.
`bulk_import_orders` adds orders and never replaces data, so it does not ask.
Cancelling a report (`tasks/cancel`) stops work that has not been published.

## 6. Secrets and rotation

| Secret | Where | How to rotate |
|---|---|---|
| `CONFIRM_HMAC_KEY` | `.dev.vars` locally; `npx wrangler secret put CONFIRM_HMAC_KEY` in production | Put a new value. Open confirmations become invalid; users confirm again. |
| `BETTER_AUTH_SECRET` | `.dev.vars`; `wrangler secret put` | Put a new value. All sessions end; users sign in again. |
| Hyperdrive connection (connector role password) | Hyperdrive config, `.env` for local scripts | Change the `stockroom_app` password in Neon, then update each Hyperdrive config. |
| Webhook signing secrets | Chosen by each subscriber, stored in their company's `CompanyEvents` object | The subscriber subscribes again with a new secret. |

No secret is in code, `wrangler.jsonc`, `NOTES.md` or chat. `.dev.vars` and
`.env` are git-ignored; only the `.example` files are committed.

## 7. Known limits (honest)

- R5: confirmations are not single-use within their 5 minutes.
- R13: Claude and ChatGPT have not yet been connected to this step, so it is not yet proven that they request `sales:read` and `sales:write`. If a client does not, its writes get `insufficient_scope`.
- The audit log is log lines (Workers Logs), not a database table, so its retention is the log retention.
- Step 16 shares the step-15 Neon branch (the free plan's 10 branches are used). Step 16 adds no migration.
