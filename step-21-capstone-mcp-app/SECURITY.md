# SECURITY.md: Stockroom Inventory (step 21)

The threat model for this server: what we protect, from whom, each risk with
its fix and the test that proves it. A risk is "Proven" only when a named
test passes. Test counts are in `NOTES.md`.

## 1. What we protect

- Business rows in Neon per company (`org_id`), under forced row-level security: settings, suppliers, products, stock movements, purchase orders and lines, stock count imports and rows
- Sign-in data in D1: users, sessions, companies, members and roles, OAuth clients
- Background work: stock count batches (Queue) and purchase-order runs (Workflow)
- Secrets: `BETTER_AUTH_SECRET`, `CONFIRM_HMAC_KEY`, the Hyperdrive connection
- The audit log (Workers Logs)

## 2. Who might attack

| Attacker | What they have |
|---|---|
| A user of company A | A valid token for A; wants B's stock or orders |
| Staff acting above their role | A valid token; wants to approve orders, import counts, adjust stock |
| A removed or demoted user | An unexpired token, or an order or import they started before |
| An outsider who writes text | A supplier or product name, an order note, a CSV cell |
| A token thief | A token for another server, or an expired one |
| A malicious client | Can change anything it sends back (confirmation state, arguments) |

## 3. Risks, fixes and proof

Tests are in `test/`. sec = `security.test.ts`, conf = `confirmation.test.ts`, po = `purchase-orders.test.ts`, imp = `imports.test.ts`, xt = `tenancy/cross-tenant.test.ts`, inv = `inventory.test.ts`.

| # | Risk | Fix | Proof | Status |
|---|---|---|---|---|
| S1 | One company reads or changes another's data | No tool takes a company or user id; forced RLS per transaction through `forTenant`; connector role without BYPASSRLS; `org_id` in every query (checked by `check-query-scope.mjs`) | xt: every read tool from B, writes from B, "the database refuses on its own"; po and imp: forged runs and messages | Proven |
| S2 | Staff approve orders, import counts, adjust stock or manage members | Role read from D1 on EVERY request; manager-only tools answer 403 | inv: "only a manager may adjust...", po: "staff ... can't approve (403)", imp: "staff can't import" | Proven |
| S3 | A manager demoted or removed after pressing approve still approves | The Workflow re-reads the decider's role right before applying; not a manager NOW means ignored, the order keeps waiting | po: "a manager DEMOTED after pressing approve is ignored" | Proven |
| S4 | A removed person confirms a delivery, or a removed creator's order goes on | The receive step re-checks membership; the check step cancels the order if its creator has left | po: "REMOVED before the goods arrive", "the CREATOR has left" | Proven |
| S5 | A manager demoted or removed mid-import keeps writing stock | The consumer re-reads the starter's role before every batch and stops the import with a reason | imp: "DEMOTED mid-import", "REMOVED mid-import" | Proven |
| S6 | A repeated queue message or retried Workflow step adds stock twice | Rows claimed first; every movement has a unique `(org_id, ref, product_id)`; every status change is guarded by the status it expects | imp: "a repeated message ... adds nothing twice"; po: replayed receive step | Proven |
| S7 | A confirmation is replayed by someone else, edited, reused for other arguments, or used late | HMAC-sealed state bound to company, user, tool and argument hash, 5-minute expiry | conf (19 tests); sec: elicitation and two-call blocks | Proven |
| S8 | A token for another server, another issuer, or expired | Issuer, audience and expiry checked (`src/identity.ts`) | sec: "tokens: issuer, audience, expiry"; auth.test.ts | Proven |
| S9 | A client acts beyond what the user granted | `inventory:read` for read tools, `inventory:write` for the rest; the role is still checked | sec: "scopes per tool" | Proven in tests |
| S10 | Outsider text (a supplier name, a note) instructs the model | Read tools never write; their text says names and notes are untrusted; approve, reject and remove need the user's own typed word; widgets render text with React | sec: "prompt injection" block; inv: "untrusted" | Proven (with the test database) |
| S11 | Oversized or malformed input | Zod 4 on every tool: SKU pattern, `PO-` pattern, enums, lengths, CSV size limits | sec: "oversized or malformed input" | Proven |
| S12 | Secrets in logs, errors or results | Short fixed error messages; state never echoed | sec: "no tool result, error or log line contains ..." | Proven |
| S13 | Nobody can tell who did what | One audit line per tool call (company, user, role, tool, outcome, ms), never arguments; orders keep `created_by`, `decided_by`, `received_by`; movements keep `created_by` | sec: "writes one audit line per tool call" | Proven |
| S14 | Stock goes negative from a mistaken sale | `recordMovement` locks the product row and refuses a sale below zero | inv: "a sale below zero is refused and changes nothing" | Proven |

## 4. Actions that confirm first

| Tool | The user types | Why |
|---|---|---|
| `approve_purchase_order` | `APPROVE` | Commits the company to pay a supplier |
| `reject_purchase_order` | `REJECT` | Closes the order for good |
| `remove_member` | the member's email | Takes away someone's access |

Each uses a form (elicitation) where the client supports it, and a two-call
token otherwise. `import_stock_count` does not ask: it is manager-only, every
row is kept as a movement with its own reference (so it can be traced and
corrected), and asking for a word before a CSV the manager just pasted adds
little. That is a choice, written down here.

## 5. Secrets

| Secret | Where | Rotate |
|---|---|---|
| `BETTER_AUTH_SECRET` | `.dev.vars`; `wrangler secret put` | New value; everyone signs in again |
| `CONFIRM_HMAC_KEY` | `.dev.vars`; `wrangler secret put` | New value; open confirmations need confirming again |
| Connector role password | the Hyperdrive config; `.env` for local scripts | Recreate with `npm run role:create`, then update Hyperdrive |

No secret is in code, `wrangler.jsonc`, notes or chat. `.dev.vars` and `.env`
are git-ignored.

## 6. Known limits (honest)

- Confirmations are not single-use within their 5 minutes. Approve and reject are guarded by the order's status, so a second use changes nothing.
- There is no per-user rate limit in this product (steps 11 to 20 had one in a Durable Object; the capstone leaves Durable Objects out). A flood of calls is limited only by Cloudflare's own limits.
- No email is sent for overdue deliveries: reminders are recorded on the order and shown in the app. Sending email is a later extra.
- The audit log is Workers Logs, so it lasts as long as the log retention.
