# TENANCY.md: how Stockroom Inventory keeps companies apart (step 21)

Each Stockroom customer (a distributor or shop) is a **company**. One server
serves all of them, and one company must never see, change or even detect
another company's stock, suppliers or orders.

## 1. Decision: shared tables with forced row-level security

- Every business table has `org_id` in its primary key and a forced policy
  `tenant_isolation` (`USING` and `WITH CHECK` on
  `current_setting('app.tenant_id', true)`). See
  `db/migrations/0002_connector_role_and_rls.sql`.
- The Worker connects as `stockroom_app`, a role with no BYPASSRLS, no
  TRUNCATE and no DELETE (stock history is append-only: a mistake is fixed by
  a new adjustment, never by deleting a movement).
- **No dedicated-database tier in the capstone.** Steps 7 to 20 had one for an
  "enterprise" customer. Stockroom Inventory's first customers are small
  distributors, so one shared database is enough; the router was removed to
  keep the product simple. A dedicated tier can come back the same way as in
  step 7 (a `tenants` row naming a Hyperdrive binding) if a large client asks.
- **Not schema per company** (most of the migration cost of separate databases
  with little of their isolation).

## 2. How the company is chosen (one context per request)

1. `src/identity.ts` verifies the token (issuer, audience `/mcp`, expiry) and
   reads the company chosen when the user connected.
2. On **every** request it reads the user's CURRENT membership and role from
   D1. Removed means 403 on the next call; demoted means no manager tools on
   the next call.
3. `src/worker.ts` builds a frozen `TenantContext` `{ orgId, userId, role, requestId }`.
4. Tools get only that context. No tool takes a company or user id (a test
   checks every input schema). There is no switch-company tool: to work in
   another company, the user reconnects and picks it.

## 3. Every place the server touches company data

| Place | How it stays in one company | Test |
|---|---|---|
| Tool queries | `forTenant()` opens the transaction and sets `app.tenant_id`; every query also says `org_id = $1` | xt, `check-query-scope.mjs` |
| Order numbers | `PO-0001` counted per company, under a per-company advisory lock; B's `PO-0001` is never A's | xt: "writes from B change only B" |
| Purchase-order Workflow | Params carry the envelope `{ orgId, userId, requestId }`; every step finds the order by company, ref AND run id; forged params stop as `invalid` | po: tenant isolation |
| Stock count Queue | Each message carries the envelope; the consumer finds the import only in that company and only if that user started it | imp: forged message |
| Status tools | `get_stock_count_status` shows only the caller's own imports in their company | imp, xt |
| Widgets | Receive only the tool's structured result, which is already scoped | inv |
| Logs | Lines carry `org` and `request`, never names or arguments | sec: audit |

## 4. Authority at run time (background work)

A purchase order can wait days for approval and delivery, and a stock count
runs after the tool call has answered. So the background code never trusts
the role captured when the work started:

- **Approve or reject:** the Workflow reads the decider's role right before
  applying. A demoted or removed manager's decision is ignored and the order
  keeps waiting for a real manager.
- **Receive:** the person who confirms the delivery must still be a member.
- **Order creator left:** the check step cancels the order with a reason.
- **Stock count:** before each batch the consumer re-reads the starter's role;
  not a manager any more stops the import with a reason.

## 5. A company's life

- **Join:** sign up, a company is created; the first user is its owner (a manager).
- **Invite:** a manager invites staff (`member`) or managers (`admin`).
- **Leave:** `remove_member` (confirmed by typing the email); the next call is refused.
- **Delete a company:** not a tool. An operator deletes its rows by `org_id`
  as the owner role, in one transaction, after a final export.

## 6. Results

The cross-tenant suite and the run-time authority tests pass with the test
database; exact counts are in `NOTES.md`. A cross-tenant leak fails the build.
