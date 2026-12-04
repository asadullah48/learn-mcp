# SECURITY.md: Stockroom sales server (step 16)

Status: **skeleton**. The step 15 code does not exist yet, so the entry points and
the ranked risks below are filled in after the step 15 code is copied into this
folder. Only rows marked "Proven" have a passing test. Nothing here is a claim
until its test passes.

## 1. What we protect (assets)

- Business rows in Neon (orders, customers, sales), per company (`org_id`)
- Auth data in D1 (users, sessions, organizations, roles)
- Per-company skills, settings and caches (KV), Durable Object state
- Secrets: HMAC key, auth secret, database URL, AI and Stripe keys
- Audit log

## 2. Who might attack (attackers)

- A signed-in user of company A trying to reach company B
- A member trying to act above their role (staff acting as admin)
- A removed or demoted user whose background job is still running
- Text inside data that outsiders can write (customer and product names from CSV imports, display names, events) trying to instruct the model
- A token issued for another server, replayed here
- Anyone on the internet sending large or malformed requests

## 3. Entry points

To fill from the step 15 code: `/mcp` tools, resources, prompts, widgets (`ui://`),
skills, elicitation retries, queue consumers, Workflow steps, tasks, events, auth routes.

## 4. Risks, fixes and the test that proves each

| # | Risk | Fix | Test that proves it | Status |
|---|------|-----|---------------------|--------|
| R1 | A confirmation (requestState or two-call token) is replayed by a user from another company | HMAC-sealed state bound to company, user, tool, argument hash and expiry (`src/security/confirmation.ts`) | `test/confirmation.test.ts`: "refuses a confirmation replayed by a user from another company" | Proven (unit) |
| R2 | Client edits the confirmation (later expiry, other company) | Signature checked before anything in the payload is trusted | "refuses a payload edited by the client", "refuses an edited signature" | Proven (unit) |
| R3 | Confirmation reused for different arguments or another tool | Argument hash and tool name in the sealed payload | "refuses changed arguments", "refuses a different tool" | Proven (unit) |
| R4 | Old confirmation accepted much later | Expiry of 300 s by default, 600 s maximum | "refuses an expired confirmation" | Proven (unit) |
| R5 | Same user reuses one confirmation twice within its expiry | Not fixed yet: the state is stateless. Option: store used nonces in a Durable Object | none yet | Open (known limit) |
| R6 | Token for another server (wrong audience) accepted | to do after step 15 code | to do | Not started |
| R7 | Injected instruction in outsider-written text (a customer or product name from a CSV import, a display name) causes a write | to do | to do | Not started |
| R8 | Removed or demoted user's background job still acts | to do | to do | Not started |
| R9 | Secrets appear in logs, errors or tool results | to do | to do | Not started |
| R10 | Oversized or malformed input | to do | to do | Not started |
| R11 | Cross-tenant: guessed IDs, injected company names, shared caches | to do | to do | Not started |

"Proven (unit)" means the module is tested on its own. It becomes "Proven" only when
the tools use it and an integration test over MCP passes.

## 5. Secrets and rotation

| Secret | Where | How to rotate |
|--------|-------|---------------|
| `CONFIRM_HMAC_KEY` | `.dev.vars` locally, `wrangler secret put` in production | Put a new value. Open confirmations become invalid; users confirm again. |

(Other secrets are added from the step 15 code.)
