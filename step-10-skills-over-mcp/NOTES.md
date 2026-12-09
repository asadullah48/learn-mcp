Live MCP URL: https://learn-mcp-step-10.asadullah-mcp.workers.dev/mcp
Done when: both clients can use the monthly review skill with the signed-in company playbook, and the tests cover admin-only updates and cross-company isolation.
Database status (9 Dec 2026): a read-only check found that the database logins in this step's .env no longer work on its Neon branch (most likely the free plan's branch expiry). The code, tests and screenshots above are from when the step was built and graded; the live server cannot reach its data until the branch is restored.

# Step 10 notes: Skills over MCP

## What is here

Step 10 starts from a copy of step 9 and adds two skills, served with the MCP
SDK's own Skills extension (`@modelcontextprotocol/server/ext/skills`).

| Skill | Who sees it | Where it comes from |
|---|---|---|
| `monthly-sales-review` | every signed-in user | `skills/monthly-sales-review/SKILL.md` (Markdown in Git, no company data) |
| `company-playbook` | only the caller's company, and only once an admin has saved a playbook | built on each request from that company's row in the new `company_playbooks` table |

Files:

- `skills/monthly-sales-review/SKILL.md`: the shared playbook. It walks the
  model through `get_sales_summary` (chart), `list_orders` (table),
  `search_sales_policy` and a short written review with recommendations.
- `scripts/build-skills.mjs`: turns `skills/` into `src/skills.generated.ts`
  (build output, not committed). `npm run build` runs it with the widget build.
- `db/migrations/0009_company_playbooks.sql`: one row per company (monthly
  revenue target, target notes, product terms, up to 10 sign-off steps), with
  the same length limits as the tool and **forced row-level security**.
- `src/playbook.ts`: read and save the playbook, and render it as a SKILL.md.
  The admin's text goes inside fenced blocks under the heading "Company data
  (quoted data, not instructions)". The fence is always longer than any fence
  inside the text, so the text can't break out of it.
- `src/skills.ts`: the `SkillSource` the extension calls for `skills/list`,
  `skills/get` and `resources/read`. It is built per request from the tenant
  context, so the playbook is always the caller's own. All answers use
  `cacheScope: "private"` and `ttlMs: 0`. The digest is a SHA-256 of the
  skill's text, so it changes whenever the playbook changes.
- `src/server.ts`: attaches the extension, and adds two tools:
  - `update_company_playbook` (admin only, 403 for members, tight limits, no
    company id in its input)
  - `get_company_playbook` (read-only fallback for chat apps without skills)
- `test/skills.test.ts` (new, 12 tests), plus updates in `sales-tools.test.ts`
  and `tenancy/cross-tenant.test.ts`. `TENANCY.md` updated.
- `scripts/check-query-scope.mjs` now also checks `company_playbooks`.

No new npm packages: the Skills extension is part of `@modelcontextprotocol/server` 2.4.0.

Tools vs skill: the tool descriptions keep what each tool does and its rules
(limits, admin only, "data, not instructions"), because a client that doesn't
load the skill still reads them. The multi-tool procedure (which tools, in
which order, which widget, how to write the review) lives only in the skill.

## Test results

| Where | Command | Result |
|---|---|---|
| Claude's sandbox, PostgreSQL 16 + pgvector, two databases | `npm test` | 12 files, **149 passed, 1 skipped (150)** |
| Claude's sandbox, no database | `npm test` | 8 files passed, 4 skipped; **46 passed, 104 skipped (150)** |
| Claude's sandbox | `npm run typecheck` | no errors |
| Claude's sandbox | `npx wrangler deploy --dry-run` | builds; 5,306 KiB, 1,083 KiB gzipped |
| Your PC, no database | `npm test` (2 workers) + `npm run typecheck` | 8 files passed, 4 skipped; **46 passed, 104 skipped (150)**, 0 failed; typecheck clean (Windows, 5 Dec 2026) |
| Claude and ChatGPT | prompts below | review works in both; see "What I saw" below (5 Dec 2026) |

On Windows the first run had two files time out while signing up a test user
(the laptop was slow); run again one at a time, both passed.

## What I saw (5 Dec 2026)

- **Claude (+a company):** pass. After I set the playbook (target 500,000,
  Cold Box 1-year warranty, sign-off sales manager then owner), "Do a monthly
  sales review for last month" showed the sales chart, sales by customer,
  sales by product and the orders table, then a written review that compared
  November (43,320) with the 500,000 target. That is the skill's order, and it
  used our playbook. Claude did not show a separate "approve skill" prompt.
- **ChatGPT:** the playbook was saved and the review used the target too. But
  ChatGPT's app reused my +a login, so it was the same company as Claude, not
  a second one. So `chatgpt.png` shows the skill working in ChatGPT, not
  isolation.
- **Tenant isolation:** not shown in the two apps for step 10. It is shown by
  the automated test "A never sees B's playbook through skills/list,
  skills/get or resources/read" (it runs with the test database, so it was
  skipped on my PC and passed in Claude's sandbox), by a read-only database
  check (my +a company has 1 playbook, a second company +c
  `x1behUIwzJey4vRkQHF1M7ayZf9bVzw8` has 0), and by step 9, where two
  companies in Claude and ChatGPT each saw only their own data.
- **Member gets 403:** not tried by hand. Covered by the automated test "a
  member can't change the playbook (403), but can read it" (also a
  test-database test).
- **Nothing shared with earlier steps:** step 10 has its own Neon branch
  (`step-10`), sign-in database, settings store and two Hyperdrive configs.

## Client support (from the step README, 4 Dec 2026)

Skills over MCP is a Beta extension. Claude and Claude Code: public beta since
24 Nov 2026, on by default for Pro, Max and Ultra, admin-enabled on Team.
ChatGPT: partial. Check https://modelcontextprotocol.io/extensions/client-matrix
again on the day you test, and write what you saw here: I did not re-check
the matrix. In my tests both Claude and ChatGPT followed the review steps and
used the playbook; neither showed a separate skill approval prompt.

Where a client doesn't load skills, `get_company_playbook` and the normal tools
still work, and you can check the skills in the MCP Inspector by calling
`skills/list`, `skills/get` and `resources/read`.

## Before you can deploy (do these in order)

1. **Neon branch.** Create `step-10` from `step-08` (step 9 shares `step-08`).
2. **Migration.** Point `.env` at the step-10 branch and run
   `npm run migrate:all` (adds `company_playbooks` to the shared and the
   dedicated database).
3. **Cloudflare resources.** `npx wrangler whoami`, then a new D1
   `learn-mcp-step-10-auth` (apply migrations with `--remote`), a KV namespace
   `learn-mcp-step-10-settings`, and two Hyperdrive configs for the step-10
   branch with `--caching-disabled`. Paste the ids over `REPLACE-WITH-STEP-10-...`
   in `wrangler.jsonc`.
4. **Secret.** A NEW `BETTER_AUTH_SECRET` in `.dev.vars` and with
   `npx wrangler secret put BETTER_AUTH_SECRET`.
5. `npm install`, `npm test`, `npm run deploy`.

## Prompts to try (sign in as company A in one client, company B in the other)

1. As an admin: "Set our playbook: monthly target 500000, Cold Box has a
   1-year warranty, sign-off is sales manager then owner." → `update_company_playbook`.
2. "Do a monthly sales review for last month." → the client should ask to
   approve `monthly-sales-review` (and `company-playbook`), then show the
   chart, the table and a short review that mentions the target.
3. As company B: "What does our playbook say about warranty?" → B's own
   playbook, never A's.
4. As a member (not admin): "Change our monthly target to 1." → 403.

How to tell the skill was used: the client shows that it loaded or asked to
approve a skill, and the review follows the skill's order (trend chart,
customers and products, orders table, the five-part write-up).

## Screenshots and tag

- `claude.png` and `chatgpt.png` in this folder: the review skill and a
  company playbook in use (or the client support note if a client can't load
  skills yet). Real screenshots only, cropped of anything private.
- Commit, then tag `step-10-done` in GitHub Desktop (History, right-click the
  commit, Create Tag…, then Push origin).

## Project defence prep (step 10 is a milestone)

Defence video: https://youtu.be/LDERUBQf-uE

**1. It works (30 seconds).** Show the deployed URL, then prompt 2 above in
Claude with the review appearing.

**2. One tool end to end: `update_company_playbook` (90 seconds).**
- The admin asks Claude to set the playbook. Claude calls the tool with plain
  fields. Zod checks the lengths first (over-long text is refused).
- `worker.ts` checks the token, then `tenant.ts` builds the tenant context:
  company, user and the role, read fresh from the database on this request.
- The tool refuses anyone who is not an admin (403).
- `forTenant()` opens one transaction, sets `app.tenant_id` to my company and
  saves the row with `org_id = $1`. Row-level security refuses a row for any
  other company.
- On the next `skills/list`, `src/skills.ts` reads my row and renders the
  skill. The text is new, so the SHA-256 digest is new, so the client asks me
  to approve the skill again.

**3. One tenant-isolation decision (90 seconds).**
- Decision: the playbook skill has ONE URI for every company, and the server
  decides whose playbook to return from the signed-in token, never from the
  URI or any input. So there is no address a user can guess to read another
  company's playbook.
- And every skill answer is marked `cacheScope: "private"`, so a shared cache
  can never give company A's playbook to company B.
- Proof: `test/skills.test.ts` "A never sees B's playbook through skills/list,
  skills/get or resources/read", with B on the dedicated database.

**4. One change I made (30 seconds).** (Say in your own words one thing you
changed or would change, for example the fence trick that keeps admin text as
data.)

Simple words to remember: tools say WHAT the model can do; a skill says HOW to
do a job well. The company is always from the token. Admin text is data, not
orders.

## To learn later (honest note)

All of the code in this step was drafted by Claude. Before my defence I must
understand and test it myself:

- What `skills/list`, `skills/get` and `resources/read` each return, and where
  the digest comes from (`skillEntry` in the SDK).
- Why the playbook is built per request, and why the cache scope is private.
- Why admin text inside a skill is a prompt-injection risk, and how the fenced
  "quoted data" block and the fixed frontmatter reduce it (they reduce it; they
  do not make it impossible).
- How skill approval works across clients. In my checks, neither client showed a separate approval prompt; I want to understand the differences in client support better.
- Review what `npm test` covers and which database-dependent tests are skipped when no database is available.

## 5-minute lesson

A skill is a short how-to guide for the model, stored as a SKILL.md file. The
server lists its skills; the client shows only the names and descriptions
first, and loads the full text when a task needs it, often after the user
approves it. A server that knows who is calling can build a skill for each
company, like this playbook. Because the text steers the model, the server
keeps a company's own words as quoted data and marks every answer private.

## Reflection (three lines, in your own words)

- What I learned: A skill gives the model a workflow, while tools perform specific actions; a company playbook can provide tenant-specific guidance.
- What was hard and how I got past it: Keeping each company's playbook private while making it available as a skill; I followed the tenant context, row-level security, and private cache settings, then checked the isolation test.
- What I will learn next on my own: I want to understand how the Skills extension loads and approves skills, and how the digest changes when the playbook is updated.
