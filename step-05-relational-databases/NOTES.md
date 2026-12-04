Live MCP URL: https://learn-mcp-step-05.asadullah-mcp.workers.dev/mcp
Done when I can explain how the tables connect, why the data is split into normal forms, and how the sales tools use it.

# Step 05 notes: Relational databases and normal forms with Neon

## What is here

This step takes sales data that started in one flat spreadsheet and organizes it into related database tables. The migrations show each stage, from the original data through 1NF, 2NF, and 3NF, and load the sample company data.

The SQL in `db/queries/anomalies.sql` shows the problems the spreadsheet can cause. The migration scripts apply each change in order. A separate script can copy sample sales into your company.

The code in `src/db.ts` opens and closes a database connection for each job. `src/sales.ts` contains the fixed sales questions and schema tools. `src/server.ts` makes those tools available as read-only MCP tools, along with the company-members tool from step 4. Every sales query is limited to the signed-in company.

The tests check the sales tools and can use a throwaway database when one is configured. `src/env.d.ts` defines the environment variables needed for type checking. `test/global-setup.ts` prepares the test database before database tests run.

Step 5 reuses the step 4 D1 auth database, so the same account can sign in. It does not change the auth tables; the D1 database ID belongs in `wrangler.jsonc`.

## How to run (PowerShell, inside `step-05-relational-databases`)

1. `npm install` (packages: everything from step 4, plus `pg` 8.23.1 and `@types/pg` 8.23.1).
2. `.dev.vars` needs `BETTER_AUTH_SECRET` (as in step 4) and `DATABASE_URL` = your **step-05-dev** branch, direct connection (pooling off). See `.dev.vars.example`.
3. `npm run migrate` applies `db/migrations/*.sql` to that branch.
4. Sign in once through the app (or use your step 4 account), find your org id with the `list_company_members` tool or in D1, then `npm run seed:mine -- <your-org-id>`.
5. Open `db/queries/anomalies.sql` in the Neon SQL editor. Predict each answer, then run it.
6. `npm run typecheck`, `npm test`, `npm run dev`.

**Deploy** (only when you decide to; it publishes a public URL):
1. Apply the migrations to the **step-05** branch too: put its direct string in `DATABASE_URL` for one run of `npm run migrate`, then switch back to dev.
2. `npx wrangler secret put DATABASE_URL` and paste the **step-05** branch's string.
3. Set `BETTER_AUTH_URL` in `wrangler.jsonc` to `https://learn-mcp-step-05.<subdomain>.workers.dev`, and `npx wrangler secret put BETTER_AUTH_SECRET`.
4. `npm run deploy`, then connect `https://learn-mcp-step-05.<subdomain>.workers.dev/mcp` in Claude and ChatGPT.

Prompts to try: "Explain how my sales database is designed and why", "What were my monthly sales?", "Who are my top 3 customers?", "Which products changed price?", "Why did the old spreadsheet give Al-Noor Pharmacy two different cities?"

## The flat spreadsheet (migration 0001)

`staging.flat_sales` has 95 rows for 48 orders (1 Dec 2025 to 19 Nov 2026). Each row repeats the customer's name, email and city and the product's name, description, category and price. What `anomalies.sql` shows on it:

| Anomaly | What happens in the sheet | Query result (local test and Neon `step-05-dev`, identical) |
| --- | --- | --- |
| Update | Al-Noor Pharmacy is in Lahore on most orders but Karachi on SO-1031 | 1 customer with 2 cities; 19 lines to change to move them |
| Insert | A new customer can't be added until they order, because 8 columns (order, product, price, quantity) must be filled | 8 NOT NULL columns |
| Delete | Delete the only order of Quick Pack Supplies or Tariq Stationers and the customer disappears too | 2 customers at risk |
| 1NF break | SO-1008, SO-1023 and SO-1037 list several products in one cell, like quantity "12; 17" | 3 rows |

## Walkthrough: from 1NF to 3NF

**1NF — one value in each field (migration 0002).** The spreadsheet breaks this rule when one row puts several product names, categories, prices, or quantities into a cell. Migration `0002` splits those entries into `staging.sales_1nf`, with one product on each order row and numeric price and quantity values. The row key is `(org_id, order_ref, product_name)`. The data grows from 95 rows to 100 because the multi-product rows become separate rows.

**2NF — each fact needs the whole key (migration 0003).** In 1NF, the key combines the company, order reference, and product name. Some fields describe only the order: its date and customer. Others describe only the product: its description and category. Only quantity and the charged unit price describe that specific product line on that specific order. Migration `0003` moves those facts into `orders_2nf`, `products_2nf`, and `order_lines_2nf`.

**3NF — non-key facts belong with their direct subject (migration 0004).** In `orders_2nf`, the customer's name and city are determined by their email address, rather than by the order itself. Keeping customer details on every order can create conflicting copies, as happened when Al-Noor Pharmacy appeared in two cities. Migration `0004` puts customer details in `customers` and has orders refer to a customer. Categories also get their own table, so category names have one stored spelling.

**Why the sold price is kept on the order line.** `order_items.unit_price` records the amount charged for that sale. It may differ from today's `products.list_price`, so old sales remain accurate after a price change. In this sample, five products changed price on 1 June 2026.

**Why company ID is part of each key.** The same numeric ID can exist in different companies. Including `org_id` in keys and relationships keeps each company's records separate and prevents links from crossing company boundaries.

## ER diagram

```mermaid
erDiagram
    customers ||--o{ orders : places
    orders ||--|{ order_items : contains
    products ||--o{ order_items : "sold as"
    categories ||--o{ products : groups

    customers {
        text org_id PK
        bigint customer_id PK
        text name
        text email "unique per company"
        text city
    }
    categories {
        text org_id PK
        bigint category_id PK
        text name "unique per company"
    }
    products {
        text org_id PK
        bigint product_id PK
        bigint category_id FK
        text name "unique per company"
        text description
        numeric list_price "current price"
    }
    orders {
        text org_id PK
        bigint order_id PK
        text order_ref "unique per company"
        bigint customer_id FK
        date order_date
    }
    order_items {
        text org_id PK
        bigint order_id PK
        bigint product_id PK
        integer quantity
        numeric unit_price "copy on purpose"
    }
```

## Test results

| Where | Database | Command | Result |
| --- | --- | --- | --- |
| Claude's Linux sandbox, 2026-12-01 | none | `npm run typecheck` | passed, 0 errors |
| Claude's Linux sandbox, 2026-12-01 | none (`TEST_DATABASE_URL` empty) | `npm test` | **21 passed, 7 skipped**, 0 failed (28 tests, 4 files) |
| Claude's Linux sandbox, 2026-12-01 | local Postgres 16, fresh database | `npm test` | **27 passed, 1 skipped**, 0 failed |
| Claude's Linux sandbox, 2026-12-01 | none | `npx wrangler deploy --dry-run` | bundled without errors |
| Your Windows PC, 2026-12-01 | none | `npm run typecheck` | passed, 0 errors |
| Your Windows PC, 2026-12-01 | none (`TEST_DATABASE_URL` empty) | `npm test` | **21 passed, 7 skipped**, 0 failed (28 tests, 4 files, 21.1 s) |
| Your Windows PC, 2026-12-01 | Neon `production` (by mistake: wrong connection string copied) | `npm run migrate` | all 5 migrations applied. pg printed an SSL-mode warning, so `.dev.vars` now uses `sslmode=verify-full`. I chose to keep these tables on production for now |
| Your Windows PC, 2026-12-01 | Neon `step-05-dev` (Postgres 18), after fixing the host in `.dev.vars` | `npm run migrate` | all 5 migrations applied (0001 to 0005), no warning |
| Neon SQL editor, 2026-12-01 | Neon `step-05-dev` | the 5 queries in `db/queries/anomalies.sql` | same answers as the local test: 1 customer with 2 cities, 19 lines, 8 NOT NULL columns, 2 customers at risk, 3 multi-product rows |
| Your Windows PC, 2026-12-01 | local D1 + `.dev.vars` (step-05-dev) | `npm run dev` | server started; `/` shows the step 05 banner; `/mcp` without sign-in returns `{"error":"unauthorized"}` (screenshots seen in chat). No tool call against Neon yet |
| Your Windows PC, 2026-12-01 | Cloudflare D1 `learn-mcp-step-04-auth` (new, APAC) | `npx wrangler d1 migrations apply learn-mcp-step-04-auth --remote` | `0001_better_auth.sql` applied (39 commands); a second run said "No migrations to apply" |
| Your Windows PC, 2026-12-01 | Neon `step-05` (fresh branch, used by the deployed server) | `node scripts/migrate.mjs` | all 5 migrations applied (0001 to 0005) |
| Cloudflare, 2026-12-01 | Worker `learn-mcp-step-05` on `asadullah-mcp.workers.dev` | `npm run deploy` (after `wrangler secret put DATABASE_URL` and `BETTER_AUTH_SECRET`) | deployed; bindings list showed no secret values |
| Claude Desktop, 2026-12-01 | deployed server | Add custom connector (Sign in now, Register automatically) | Connected; 4 read-only tools listed: answer_business_question, compare_designs, describe_schema, list_company_members |
| Your Windows PC, 2026-12-01 | Neon `step-05` | `wrangler secret bulk` (replaced a `DATABASE_URL` secret that a paste had cut short; the log said "cannot connect to the specified address") | after this, `describe_schema` answered from Neon; a new company had 0 orders, as expected |
| Your Windows PC, 2026-12-01 | Neon `step-05` | `node scripts/seed-my-company.mjs <my-org-id>` | copied the demo sales into my company |
| Claude Desktop, 2026-12-01 | deployed server | "explain how my sales database is designed" and "who are my top 3 customers" | Claude explained the 5 tables and answered: Green Valley Clinic 241,790; Zam Zam Superstore 219,380; Hassan Traders 171,560 |
| ChatGPT desktop app (Free plan), 2026-12-02 | deployed server | Settings > Plugins > MCPs > custom MCP (Streamable HTTP, OAuth via Authenticate) | after sign-in, a chat explained the 5 tables and gave the same top 3 as Claude (Green Valley Clinic 241,790; Zam Zam Superstore 219,380; Hassan Traders 171,560). Screenshot: `chatgpt.png` |
| Claude's Linux sandbox, 2026-12-02 | local Postgres 16, fresh database | `npm test` after the describe_schema fix (skip Postgres 18 NOT NULL constraints, contype 'n') | **27 passed, 1 skipped**; without a database 21 passed, 7 skipped |
| Your Windows PC, 2026-12-02 | none (`TEST_DATABASE_URL` empty) | `npm run typecheck`, `npm test`, `npm run deploy` after the fix | typecheck passed; **21 passed, 7 skipped** (28 tests, 18.5 s); deployed version 4b12fd9c |
| Live server, 2026-12-02 | Neon `step-05` (Postgres 18) | `describe_schema` | only primary key, foreign key, unique and check constraints listed; the Postgres 18 NOT NULL entries are gone |

Per file: `auth` 10, `tenant-isolation` 4, `stateless` 1, `sales-tools` 13 (6 without a database, 7 with one; the "database not connected" test only runs when there is none).

**Why "with" and "without" differ:** database tests need a throwaway Postgres in `TEST_DATABASE_URL` (for example a Neon branch `step-05-test`). The tests write fixture rows there, so never point it at your dev or production branch. Without it, those 7 tests are skipped and the rest still run.

**Not checked yet:** `npm run dev` against Neon, and any connection from the real Claude or ChatGPT apps. The migrations ran on Postgres 16 in the sandbox and on Neon `step-05-dev` (Postgres 18) on 2026-12-01, and the anomaly queries gave the same answers on both. The app itself has not run against Neon yet.

## Tenant isolation in this step

- Every business table has `org_id` in its primary key and foreign keys (see the ER diagram), so a row can't point at another company's row.
- Every query in `src/sales.ts` filters on `org_id = $1`, and `$1` is always `identity.orgId` from the verified token. No tool accepts a company id, a user id or SQL.
- Test "another company sees none of this company's sales" proves it for `answer_business_question` and `compare_designs`.
- This is only the application's `WHERE` clause. Step 6 adds row-level security in the database, so a forgotten `WHERE` can't leak.

## Screenshots

Save them in this folder as `claude.png` and `chatgpt.png`: the model explaining the schema and answering a business question. Take them yourself after deploying, and crop out anything private.

## To learn later

The SQL, code, tests and notes in this step were drafted by AI (Claude) and tested only in Claude's Linux sandbox. I have not reviewed every line yet. Before I tag this step and defend it, I must:

- Run `npm run migrate` on my own Neon dev branch and a fresh branch, and check the row counts myself.
- Predict, then run, every query in `db/queries/anomalies.sql`.
- Explain 1NF, 2NF and 3NF in my own words using this data, without reading these notes.
- Explain why `unit_price` is copied on purpose, and why `org_id` is in every key.
- Read `scripts/migrate-lib.mjs` and explain why each file runs in its own transaction.
- Run `npm install`, `npm run typecheck` and `npm test` on Windows and write your own numbers above.
- Read `src/sales.ts` and explain one question's SQL line by line, including why `org_id = $1` appears in every join.
- Deploy, connect from Claude and ChatGPT, and take the screenshots yourself.

## Reflection

What I learned: Normalizing the sales sheet separates customer, product, order, and order-line facts; the order line keeps the price actually charged.
What was hard: I caught that I had run migrations on the production branch by mistake, so I kept those tables there, checked the connection host carefully, and verified the later dev-branch migration and anomaly queries.
What I would do differently: I would confirm the branch and host before every migration, starting with the dev branch before touching production.
