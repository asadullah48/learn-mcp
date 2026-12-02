Live MCP URL: https://learn-mcp-step-06.asadullah-mcp.workers.dev/mcp  (deployed 2026-12-02, version 0c3afcda)
Done when: Claude and ChatGPT can page through orders and create an order on the live server, the tests pass, and row-level security keeps every company to its own rows.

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

Per file, with a database: `auth` 10, `data-matrix` 39, `sales-tools` 19 passed and 1 skipped (the "database not connected" test only runs without one), `stateless` 1, `tenant-isolation` 4.

**Why "with" and "without" differ:** database tests need a throwaway database for both roles (`TEST_DATABASE_URL` and `TEST_APP_DATABASE_URL`, for example a Neon branch `step-06-test`). Never point them at dev or production.

**Note on the local test database:** its owner `postgres` is a superuser, which ignores privileges. So the "no TRUNCATE" check reads the table access lists instead of trying a TRUNCATE as the owner. On Neon the owner is not a superuser.

## What went wrong: the Neon console role could bypass row-level security

On 2026-12-02 I created `stockroom_app` from the Neon console. The migration rejected it because the console had given it `BYPASSRLS`, which lets a database role ignore row-level security (RLS). The role also had `CREATEROLE`, `CREATEDB`, and membership in `neon_superuser`, so it had much more access than the Worker needs. The owner could not remove those rights with `ALTER ROLE`; Neon rejected the change because the owner lacked the required admin option for that role.

I deleted that role and used `npm run role:create` to make it with limited rights. The migration and data-matrix test now reject connector roles that can bypass RLS, create roles or databases, or inherit another role’s access. The failed migration stopped an unsafe setup before the Worker used it. The key lesson: check the permissions a role actually has, not just where it was created.

## What went wrong: Claude could not page or identify a customer

Claude Desktop testing on 2026-12-02 exposed two tool problems. `list_orders` returned its next-page cursor only in structured data, while the readable message did not include the cursor Claude needed to request another page. The message now includes it, and a test checks that behavior.

`create_order` also asked for a customer email, but the available tools did not show customer emails. Claude could not safely guess one. The tool now identifies a customer by the exact name shown by `list_orders`, with city available to distinguish customers who share a name. A customer in another company receives the same “not found” result as a customer that does not exist, so the tool does not reveal whether another company has that customer.

After these fixes, the recorded sandbox run passed typecheck, 74 tests with a database and 23 tests without one; one database test was skipped, and 52 tests were skipped without database connection strings.

## What went wrong: changing the auth secret broke sign-in

Steps 4, 5 and 6 use the same Better Auth sign-in database in D1. Better Auth encrypts its signing key using `BETTER_AUTH_SECRET`. I deployed step 6 with a new secret, so it could not decrypt the existing key; Claude's sign-in failed with a 500 error at `/api/auth/oauth2/token` after the Allow step. `wrangler tail` showed “Failed to decrypt private key.”

The fix was to use the same secret for steps 5 and 6, because they share that auth database, and delete the old `jwks` row so Better Auth could create a fresh key. Claude Desktop then connected. A Worker can use a different secret only when it has a separate auth database and key set.

## What went wrong: npm printed a database password

Creating Hyperdrive with `npx wrangler ... --connection-string="$app"` exposed the full command in npm's output, including the database password. That password appeared in my chat. I rotated it by running `npm run role:create`, which assigns a new random password to the existing restricted role, then updated Hyperdrive with the new connection string. I invoked Wrangler directly through `node_modules` so npm would not print the command. The exposed password no longer works.

The lesson: do not pass secrets on a command line that a wrapper such as npm or npx may echo. Use a safer invocation and rotate a secret if it has been exposed.
## Planted bugs (book lesson 19.12)

Each bug was planted in a copy of the code in Claude's sandbox on 2026-12-01, the tests were run, then the bug was removed. (That run had 72 tests; the TRUNCATE check was added on 2026-12-02.)

| Bug | What happened | Caught? |
| --- | --- | --- |
| 1. `list_orders` with no `WHERE org_id` | Matrix stayed green (57 passed): row-level security still hid company B's rows. With RLS also turned off on `orders`, 3 matrix tests failed. | By RLS, not by the matrix alone. This is the point of two layers. |
| 2. `categories` policy without `WITH CHECK` | 1 failed: "every policy has both USING and WITH CHECK". | Yes |
| 3. `answer_business_question` outside `forTenant` | 5 failed: no company set, so RLS returned nothing and exact totals broke. | Yes |

After removing all three: 72 passed, 1 skipped.

## Tenant isolation in this step

- The company comes only from the verified token. No tool takes a company or user id.
- `forTenant` sets the company per transaction with `set_config(..., true)`, so it can't leak to the next request on a pooled connection.
- Row-level security is FORCED on all 6 tables with no `TO` clause, so it applies to every role, the owner too. No company set means no rows.
- The connector has no BYPASSRLS, no CREATE, no TRUNCATE, and can't read `schema_migrations` or the 1NF/2NF tables.
- `create_order` gives the same "not found" for another company's customer as for a made-up one, so it can't be used to probe.
- Hyperdrive caching is off (see above).
- Proof: `test/data-matrix.test.ts`.

## Screenshots

Save them in this folder as `claude.png` and `chatgpt.png`: paging through orders and creating an order. Take them yourself after deploying, and crop out anything private.

## To learn later

The SQL, code, tests and notes in this step were drafted by AI (Claude) and tested in Claude's Linux sandbox. I must still:

- Explain in my own words why FORCE matters, and why the policy has no `TO` clause.
- Explain why `set_config(..., true)` (local to the transaction) is safe with a connection pool and `false` would not be.
- Explain the Hyperdrive caching risk without reading these notes.
- Explain why a role made in the Neon console breaks row-level security, and why the owner couldn't fix it.
- Explain why two Workers sharing one auth database must share BETTER_AUTH_SECRET.
- Plant one bug myself and watch a test fail.
- Read `createOrder` and explain why the whole order is one transaction.
