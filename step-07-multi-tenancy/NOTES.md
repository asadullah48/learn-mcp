Live MCP URL: https://learn-mcp-step-07.asadullah-mcp.workers.dev/mcp
Done when: I consider step 7 complete when each signed-in company sees only its own orders, company A uses the shared database, company B uses the dedicated database, and the cross-company checks refuse access.
Database status (9 Dec 2026): a read-only check found that the database logins in this step's .env no longer work on its Neon branch (most likely the free plan's branch expiry). The code, tests and screenshots above are from when the step was built and graded; the live server cannot reach its data until the branch is restored.

# Step 07 notes: multi-tenancy

## What is here

- `TENANCY.md`: the three isolation models compared, the decision (shared
  tables with forced RLS for most companies, a dedicated Neon database for an
  enterprise tier), every place company data is touched, known limits and the
  test results.
- `src/tenant.ts`: the tenant context (`createTenantContext`), `tenantKey`,
  `tenantObjectName`, `TenantEnvelope` / `tenantEnvelope`.
- `src/db.ts`: the tenant router (`lookupRoute`, `forTenant`). Shared tier uses
  `HYPERDRIVE`; a company with a `tenants` row uses its own binding
  (`HYPERDRIVE_ENTERPRISE`). Both set `app.tenant_id` for one transaction.
- `src/settings.ts`: company settings in Neon, cached in KV under
  `org:<orgId>:settings` (5 minutes), cleared on update.
- `src/members.ts`: `list_my_companies`, `invite_member`, `remove_member`.
- `db/migrations/0007_tenants_and_settings.sql`: `tenants` and
  `company_settings`, both with forced RLS.
- Scripts: `npm run migrate:all` (shared + every dedicated database),
  `npm run tenant:set`, `npm run seed:mine -- <org-id> --dedicated ENTERPRISE`,
  `npm run role:create -- --also-database ...`.
- `test/tenancy/`: the cross-tenant suite (A shared, B dedicated) and unit
  tests for the tenant helpers.

Tools (12): describe_schema, answer_business_question, compare_designs,
list_orders, get_sales_summary, create_order, list_company_members,
list_my_companies, get_company_settings, update_company_settings (admin),
invite_member (admin), remove_member (admin, destructive, confirm first).

## Test results

| Where | Command | Result |
|---|---|---|
| Sandbox, PostgreSQL 16, two databases | `npm test` | 8 files, **106 passed, 1 skipped (107)** |
| Sandbox, no database | `npm test` | **30 passed, 77 skipped (107)** |
| Sandbox | `npm run typecheck` | no errors |
| My Windows PC, no database | `npm test` | 30 passed, 77 skipped (107), 3 Dec 2026 |
| My Windows PC, Neon test branch | `npm test` | (fill in) |

The 1 skipped test with a database is the "database not connected" message,
which only runs without one.

## Screenshots

- `claude.png`: two users in different companies, each seeing only their own
  orders, and a cross-company request refused.
- `chatgpt.png`: the same in ChatGPT.

## Which database did each company reach?

Checked 4 Dec 2026 on the live step-07 branch, counting orders where org_id is the company:

| Company | Tier | Connected in | Orders in neondb (shared) | Orders in stockroom_enterprise (dedicated) |
|---|---|---|---|---|
| A: Asadullah Shafique's company | shared | ChatGPT | 48 | 0 |
| B: shafique son's company | dedicated (HYPERDRIVE_ENTERPRISE) | Claude | 0 | 48 |

## What went wrong

- On Neon the owner role (neondb_owner) can bypass row-level security. The seed script counted my new company's orders as the owner and saw every company's rows (98), so it refused to seed. Fixed: every read in `scripts/seed-my-company.mjs` now also says `where org_id = $1`. The Worker is not affected: it connects as stockroom_app, which has no BYPASSRLS.
- `wrangler hyperdrive create ... --caching-disabled` left caching ON. I turned it off with `wrangler hyperdrive update <id> --caching-disabled true` and checked with `hyperdrive get`.

## To learn later

Honest note: the code in this step was drafted by Claude, and I reviewed and
ran it. Things I want to understand better in my own words:

- Why `set_config(..., true)` (transaction-local) matters with a connection
  pool, and what would leak with `false`.
- How the company picker and `isContinuation` stop a picker loop.
- Why the owner role can bypass RLS but the connector role can't.
- What a real email verification flow would add to invitations.

## Reflection

What I learned: Tenant identity must come from the verified sign-in and be carried into each database transaction so row-level security can keep company data separate.
What was hard: Seeding data as the Neon owner gave misleading results because that role can bypass row-level security; I fixed the seed queries to filter by the company ID and checked the Worker uses the restricted connector role.
What I would do differently: I would check the database role permissions and verify both shared and dedicated routes with real company accounts earlier, before relying on local tests.
