Live MCP URL: https://learn-mcp-step-06.asadullah-mcp.workers.dev/mcp  (deployed 2026-12-02, version 0c3afcda)
Done when: Claude and ChatGPT can browse orders page by page and record an order, while RLS confines each request to its company's rows.
Database status (9 Dec 2026): a read-only check found that the database logins in this step's .env no longer work on its Neon branch (most likely the free plan's branch expiry). The code, tests and screenshots above are from when the step was built and graded; the live server cannot reach its data until the branch is restored.

# Step 06 notes: Neon in production (Hyperdrive, least privilege, row-level security)

## What is here

Copied from `step-05-relational-databases` (source and config only), then changed:

| File | What it does |
| --- | --- |
| `db/migrations/0006_connector_role_and_rls.sql` | Grants the connector role `stockroom_app` only SELECT, INSERT, UPDATE and DELETE on the 5 business tables (and SELECT on `staging.flat_sales`). Revokes TRUNCATE from every role, the owner too. ENABLEs and FORCEs row-level security with one `tenant_isolation` policy (USING and WITH CHECK on `app.tenant_id`) on all 6 tables. |
| `scripts/create-connector-role.mjs` | `npm run role:create`: creates `stockroom_app` with SQL as the owner (LOGIN only: no BYPASSRLS, CREATEROLE, CREATEDB or role membership), with a random password it writes straight into `.env` and never prints. Run it once per branch. |
| `src/db.ts` | `forTenant(env, identity, fn)`: the only way a tool reaches Neon. Opens one connection through Hyperdrive, `begin`, `set_config('app.tenant_id', $1, true)` with the company from the verified token, runs the tool's queries, `commit` (or `rollback` on any error), closes. |
| `src/sales.ts` | Step 5's questions plus `listOrders` (cursor pagination), `salesSummary` (by month, product or customer) and `createOrder` (validated, one transaction). |
| `src/server.ts` | 7 tools: `describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary` (all read-only), `create_order` (writes), `list_company_members` (from step 4). |
| `scripts/seed-my-company.mjs` | Rewritten for forced RLS: in one transaction it reads as the demo company, then writes as yours. |
| `test/data-matrix.test.ts` | The data matrix (book lesson 19.12): company A against every table and tool, looking for company B's rows. Plus checks on the database settings themselves. |
| `scripts/check-query-scope.mjs` | `npm run check:queries`, and the first thing `npm test` runs. Reads every SQL string in `src/` and fails if a query on a business table has no `org_id = $1`, or names a table (or alias) that isn't filtered by `org_id`. Needs no database. |
| `test/query-scope.test.ts` | The same check against a real database: as the owner, inside one transaction, it switches row-level security OFF, runs every tool's queries for company A, checks nothing of company B comes back, then rolls back. |
| `.env.example` | Database strings for the CLI, scripts and tests. The Worker never sees this file. |
| `.dev.vars.example` | Worker secrets for `npm run dev`: only `BETTER_AUTH_SECRET` and the local `BETTER_AUTH_URL`. |

**Two roles, two files.** The owner role (`neondb_owner`) runs migrations and lives only in `.env`. The connector role (`stockroom_app`) is the only role the Worker uses, through Hyperdrive. So the owner password never becomes a Worker variable.

## Why Hyperdrive query caching is OFF

Hyperdrive can cache the result of a read query and hand it back to the next identical query. The cache key is the SQL text and its parameters. It does not see `set_config('app.tenant_id', ...)`, which runs as a separate statement. So company A and company B sending the same `select ... from orders` could get each other's cached rows, even though row-level security is perfect inside Postgres. Turning caching off (`--caching-disabled`) closes that gap (book lesson 19.9).

## How to run (PowerShell, inside `step-06-neon-production`)

**One-time Neon setup** (in the Neon console):
1. Branches: create `step-06` from `step-05`, then `step-06-dev` from `step-06`. Auto-delete: never.
2. Copy the owner's direct string (pooling off) for `step-06-dev` into `.env` as `MIGRATION_DATABASE_URL`. See `.env.example`.
3. `npm run role:create`: creates `stockroom_app` on `step-06-dev` and writes its string into `.env`. **Don't** create the role in the Neon console (see "What went wrong" below).

**Every time:**
1. `npm install`
2. `npm run migrate` (applies only 0006 on a branch copied from step-05).
3. `npm run typecheck`, `npm test`, `npm run dev`.

**Deploy:**
1. `npm run role:create -- --host <step-06 endpoint id> --env-key STEP06_APP_DATABASE_URL`, then run 0006 on `step-06` too (same trick as step 5: swap the branch host in memory, run `node --env-file=.env scripts/migrate.mjs`).
2. `npx wrangler hyperdrive create learn-mcp-step-06 --caching-disabled --connection-string="<STEP06_APP_DATABASE_URL from .env>"` and paste the id into `wrangler.jsonc`.
3. `npx wrangler secret put BETTER_AUTH_SECRET` (a new random value).
4. `npm run deploy`, then connect `.../mcp` in Claude and ChatGPT.

## Test results

| Where | Database | Command | Result |
| --- | --- | --- | --- |
| Claude's Linux sandbox, 2026-12-02 | none (`.env` without test strings) | `npm run typecheck` | passed, 0 errors |
| Claude's Linux sandbox, 2026-12-02 | none | `npm test` | **23 passed, 51 skipped**, 0 failed (74 tests, 5 files) |
| Claude's Linux sandbox, 2026-12-02 | local Postgres 16, fresh database, owner `postgres` + connector `stockroom_app` | `npm test` | **73 passed, 1 skipped**, 0 failed |
| Claude's Linux sandbox, 2026-12-02 | local Postgres 16, owner `sim_owner` (NOT a superuser, only CREATEROLE, like Neon's owner), connector made by `npm run role:create` | `npm run role:create`, `npm run migrate`, `npm test` | console-like role (BYPASSRLS, CREATEDB, member of `pg_read_all_data`) refused by both `role:create` and 0006; after creating it with the script: migrate applied 0001 to 0006, **73 passed, 1 skipped** |
| Your Windows PC, 2026-12-02 | Neon `step-06-dev`, console-made `stockroom_app` | `npm run migrate` | 0001 to 0005 skipped, **0006 FAILED on purpose**: "stockroom_app must not be a superuser or have BYPASSRLS" |
| Your Windows PC, 2026-12-02 | Neon `step-06-dev`, console role deleted | `npm run role:create` | `stockroom_app ready on ep-snowy-dew-bizoidnc...` (password not shown) |
| Your Windows PC, 2026-12-02 | Neon `step-06-dev`, script-made `stockroom_app` | `npm run migrate` | 0001 to 0005 skipped, **0006 applied** (role guard passed) |
| Your Windows PC, 2026-12-02 | none | `npm run typecheck` | passed, 0 errors (wrangler 4.169.1) |
| Your Windows PC, 2026-12-02 | none (test strings empty) | `npm test` | **23 passed, 51 skipped**, 0 failed (74 tests, 5 files) |
| Your Windows PC, 2026-12-02 | Neon `step-06` (production for this step) | `role:create --host ep-twilight-morning-bix91cod --env-key STEP06_APP_DATABASE_URL`, then `migrate` with the host swapped in memory | role ready; 0001 to 0005 skipped, **0006 applied** |
| Your Windows PC, 2026-12-02 | Cloudflare | `wrangler hyperdrive create learn-mcp-step-06 --caching-disabled`, then `hyperdrive update` | Hyperdrive id `6598a7315a454ecaa9f7ad1d46d6b2f1`, user `stockroom_app`, `"caching": { "disabled": true }` |
| Your Windows PC, 2026-12-02 | Cloudflare | `wrangler deploy`, `wrangler secret bulk` (new BETTER_AUTH_SECRET), POST `/mcp` with no token | deployed version `296eec27-b21d-413e-a43f-1647137ec5b6` with bindings AUTH_DB, HYPERDRIVE; secret created; **401** (sign-in required, correct) |
| Your Windows PC, 2026-12-02 (after the 2 tool fixes) | none | `npm run typecheck` | passed, 0 errors |
| Your Windows PC, 2026-12-02 (after the 2 tool fixes) | none (test strings empty) | `npm test` | **23 passed, 52 skipped**, 0 failed (75 tests, 5 files) |
| Your Windows PC, 2026-12-02 (after the 2 tool fixes) | Cloudflare | `wrangler deploy` | version `0c3afcda-744d-4478-a920-0de4a4758b80` |
| Claude's Linux sandbox, 2026-12-02 (after adding the query check) | none | `npm run typecheck` | passed, 0 errors |
| Claude's Linux sandbox, 2026-12-02 (after adding the query check) | none (test strings empty) | `npm test` | query scope check passed; **23 passed, 54 skipped**, 0 failed (77 tests, 6 files) |
| Claude's Linux sandbox, 2026-12-02 (after adding the query check) | local Postgres 16, fresh database, owner `postgres` + connector `stockroom_app` | `npm test` | query scope check passed; **76 passed, 1 skipped**, 0 failed (77 tests, 6 files) |
| Your Windows PC, 2026-12-02 (after adding the query check) | none | `npm run typecheck` | passed, 0 errors |
| Your Windows PC, 2026-12-02 (after adding the query check), first run | none (test strings empty) | `npm test` | query scope check passed; **3 failed** by timeout (the first sign-up test in 3 files hit the 30 s limit), 12 passed, 62 skipped |
| Your Windows PC, 2026-12-02 (after adding the query check), re-run with no code change | none (test strings empty) | `npm test` | query scope check passed; **23 passed, 54 skipped**, 0 failed (77 tests, 6 files) |

Per file, with a database (latest run): `auth` 10, `data-matrix` 39, `query-scope` 2, `sales-tools` 20 passed and 1 skipped (the "database not connected" test only runs without one), `stateless` 1, `tenant-isolation` 4.

**About the Windows timeouts:** the first test in each file signs up a user (real password hashing in the local Workers runtime). On the re-run those took about 19 s each, close to the 30 s limit, so a busy PC can push them over. This is a slow test start, not a wrong answer. To learn later: whether to raise the limit or warm up the runtime once.

**Why "with" and "without" differ:** database tests need a throwaway database for both roles (`TEST_DATABASE_URL` and `TEST_APP_DATABASE_URL`, for example a Neon branch `step-06-test`). Never point them at dev or production.

**Note on the local test database:** its owner `postgres` is a superuser, which ignores privileges. So the "no TRUNCATE" check reads the table access lists instead of trying a TRUNCATE as the owner. On Neon the owner is not a superuser.

## What went wrong: the Neon console role could bypass row-level security

I first created `stockroom_app` in the Neon console. The migration stopped because that role had `BYPASSRLS`, which tells Postgres to ignore row-level security policies. The console role also had permission to create roles and databases, plus membership in `neon_superuser`. Those rights were broader than the Worker needs. The database owner could not remove them because it did not have the admin option for that role.

I removed the console role and created a new one with `npm run role:create`. That script gives the Worker a restricted login. The migration and data-matrix checks reject roles that can bypass RLS, create other roles or databases, or inherit extra privileges. I learned to verify a role’s actual attributes and memberships; the console’s “add role” flow did not make a least-privilege role.

## What went wrong: Claude could not page or identify a customer

The first `list_orders` response included the next-page cursor in machine-readable data, but left it out of the message Claude used to decide what to do next. Claude therefore had no cursor to send for the following page. I added the cursor to the readable response and a test to keep it there.

The first `create_order` tool required a customer email, but none of the tools showed customer emails. Guessing one would risk creating the order for the wrong person. The tool now uses the exact customer name returned by `list_orders`; city distinguishes customers with the same name. If a customer belongs to another company, the result is the same “not found” message as for an unknown customer, so the tool does not reveal another company’s records.

The recorded checks after these fixes were: typecheck passed; with a database, 74 tests passed and 1 was skipped; without database connection strings, 23 passed and 52 were skipped. These are the recorded sandbox results, not a new run for this notes edit.

## What went wrong: changing the auth secret broke sign-in

Steps 4, 5 and 6 store Better Auth data in the same D1 database. Better Auth uses `BETTER_AUTH_SECRET` to protect its signing key there. I deployed step 6 with a different secret, so it could not read the existing key. Claude's sign-in then failed after the Allow step with a 500 error, and `wrangler tail` reported “Failed to decrypt private key.”

I made steps 5 and 6 use the same secret because they share that database, then removed the old `jwks` row so Better Auth could make a key protected by the shared secret. Claude Desktop connected after that. If a Worker has its own auth database and key set, it can use its own secret.

## What went wrong: npm printed a database password

I passed Hyperdrive a connection string through `npx wrangler`. npm printed the command it was running, which included the password, and the password appeared in my chat. I changed the connector password with `npm run role:create`, then updated Hyperdrive to use the new connection string. I ran Wrangler directly from `node_modules` so npm would not echo the command. The exposed password no longer works.

I learned that a secret in a command argument may be copied into logs or chat by the tool that launches the command. If that happens, rotate the credential and update the service that uses it.
## Planted bugs (book lesson 19.12)

Planted one at a time in Claude's sandbox on 2026-12-02 (local Postgres 16, the 77-test version), following the updated step 6 instructions. Each was removed after its run, and the files were checked back to their original state (same md5).

| Bug | Static query check | Data matrix | Query check with RLS off | Who catches it |
| --- | --- | --- | --- | --- |
| 1. The `categories` policy's `WITH CHECK` set to `true` | passed (it reads queries, not policies) | **2 failed**: "connector acting as A can't write a row for B (WITH CHECK)" and "every policy has both USING and WITH CHECK on app.tenant_id" | passed | The data matrix |
| 2. `answer_business_question` run outside `forTenant` (no company set) | passed | **1 failed**: "company A's totals are exactly its own" (RLS returned nothing) | passed | The data matrix |
| 3. `list_orders` with no `org_id` in its WHERE (`where $1::text is not null`) | **FAILED**: "no `org_id = $1`" | passed, all 39: row-level security still hid company B's rows | **1 failed**: 50 orders came back instead of company A's 3 | The query checks, **not** the matrix |

**Which check catches which bug.** The data matrix tests what a company can *see and write*, so it catches a broken policy and a missing company setting. It can't catch bug 3, because row-level security hides the leak. The query checks take that safety net away (one by reading the SQL, one by switching RLS off inside a rolled-back transaction), so they catch a query that relies on RLS alone. Two layers: the query filters by company, and the database enforces it as well.

(The first version of bug 3 used `where true`. It made `list_orders` fail with an error, because `$1` was no longer used, so it didn't test a quiet leak. The version above keeps `$1` and leaks quietly.)

After removing all three: 76 passed, 1 skipped, and the static check passed.

## Tenant isolation in this step

- The company comes only from the verified token. No tool takes a company or user id.
- `forTenant` sets the company per transaction with `set_config(..., true)`, so it can't leak to the next request on a pooled connection.
- Row-level security is FORCED on all 6 tables with no `TO` clause, so it applies to every role, the owner too. No company set means no rows.
- The connector has no BYPASSRLS, no CREATE, no TRUNCATE, and can't read `schema_migrations` or the 1NF/2NF tables.
- `create_order` gives the same "not found" for another company's customer as for a made-up one, so it can't be used to probe.
- Hyperdrive caching is off (see above).
- Proof: `test/data-matrix.test.ts` (what a company can see and write), plus `scripts/check-query-scope.mjs` and `test/query-scope.test.ts` (every query filters by company on its own, even with RLS off).

## Screenshots

- `claude.png`: Claude Desktop pages through orders (3 per page, two pages) and creates order WEB-50D7974F for Hassan Traders.
- `chatgpt.png`: ChatGPT pages through orders; page 1 already shows the order Claude created, so both clients read the same live database.
- `chatgpt-2.png`: ChatGPT creates order WEB-3F8E8153 for City Mart. With a customer that doesn't exist (Bilal Mart) it refused to guess and asked which customer was meant.

## To learn later

The SQL, code, tests and notes in this step were drafted by AI (Claude) and tested in Claude's Linux sandbox. I must still:

- Explain in my own words why FORCE matters, and why the policy has no `TO` clause.
- Explain why `set_config(..., true)` (local to the transaction) is safe with a connection pool and `false` would not be.
- Explain the Hyperdrive caching risk without reading these notes.
- Explain why a role made in the Neon console breaks row-level security, and why the owner couldn't fix it.
- Explain why two Workers sharing one auth database must share BETTER_AUTH_SECRET.
- Plant one bug myself and watch a test fail.
- Read `createOrder` and explain why the whole order is one transaction.

## Reflection

What I learned: Row-level security adds a database check behind the company filter in each query, and the Worker needs a role that cannot bypass that check.
What was hard: The Neon console role had BYPASSRLS and broader permissions than the Worker needed, so I replaced it with the restricted role script and checked the role and isolation tests.
What I would do differently: I would check role permissions before connecting it to the Worker and keep database passwords out of commands that might print them; if a password leaks, I would rotate it right away.
