Live MCP URL: https://learn-mcp-step-11.asadullah-mcp.workers.dev/mcp
Done when: each signed-in user has a private draft, can submit it as an order, and per-user write limits and company isolation are verified in the tests and both clients.
Database status (9 Dec 2026): a read-only check found that the database logins in this step's .env no longer work on its Neon branch (most likely the free plan's branch expiry). The code, tests and screenshots above are from when the step was built and graded; the live server cannot reach its data until the branch is restored.

# Step 11 notes: Durable Objects (draft orders and a per-user rate limit)

## What is here

Step 11 starts from a copy of step 10 and adds a `UserState` Durable Object:
ONE object per signed-in user in a company, named
`org:<orgId>:user:<userId>` with the step 7 `tenantObjectName` helper.

- `src/user-state.ts`: the `UserState` class.
  - `takeWriteToken()`: a sliding-window rate limit, at most **20 write calls
    per user per minute**. The check and the update happen inside the object
    with nothing in between, so simultaneous calls can't both slip through.
  - `addToDraft()`, `getDraft()`, `clearDraft()`: the draft order (customer,
    city, up to 20 products). Adding a product again increases its quantity.
  - `alarm()`: every change sets a timer for 24 hours later; when it fires, a
    draft untouched for a day is deleted. With no requests and no alarm due,
    the object sleeps and costs nothing.
- `src/user-state-client.ts`: `userState(env, tenant)`, the only way the
  server reaches an object, by the name built from the verified token.
- `src/index.ts`: exports `UserState` (Durable Object classes must be exported
  from the main module). `wrangler.jsonc`: the `USER_STATE` binding and the
  `v1` migration (`new_sqlite_classes`).
- `src/server.ts`:
  - New tools: `add_to_draft`, `view_draft` (read-only), `clear_draft`
    (destructive, but only the draft), `submit_draft`.
  - `submit_draft` uses the same `createOrder()` and transaction as
    `create_order`, and clears the draft only after the order is saved, and
    only if the draft did not change while saving.
  - Every write tool (`create_order`, the draft tools, `update_company_settings`,
    `invite_member`, `remove_member`, `add_policy_document`,
    `update_company_playbook`) first calls `writeLimit()`. Over the limit, it
    returns "Rate limit reached ... Nothing was changed. Wait N seconds, then
    try this call again."
- `test/user-state.test.ts` (new, 13 tests). `TENANCY.md` updated.

No new npm packages. The `/mcp` handler stays stateless (`createMcpHandler`):
the state lives in one object per USER, not one object per MCP session as the
old `McpAgent` pattern did.

## Test results

| Where | Command | Result |
|---|---|---|
| Claude's sandbox, PostgreSQL 16 + pgvector, two databases | `npm test` | 13 files, **162 passed, 1 skipped (163)** |
| Claude's sandbox, no database | `npm test` | 9 files passed, 4 skipped; **57 passed, 106 skipped (163)** |
| Claude's sandbox | `npm run typecheck` | no errors |
| Claude's sandbox | `npx wrangler deploy --dry-run` | builds; `USER_STATE` bound; 5,318 KiB, 1,086 KiB gzipped |
| Your PC, no database | `npm test` + `npm run typecheck` | 9 files passed, 4 skipped; **57 passed, 106 skipped (163)**, 0 failed; typecheck clean (Windows, 6 Dec 2026) |
| User-reported Windows run, Neon `step-11-test` (shared and dedicated databases) | `npm test` | 13 files, **162 passed, 1 skipped (163)**, 0 failed (`130.18s`, 6 Dec 2026); included the shared and dedicated test database pair |
| Codex rerun, Windows, Neon `step-11-test` configured | `npm test -- --maxWorkers=1` | Build and query-scope check passed; retrieval eval was **8/10**, both abstentions passed, and the result met baseline. Vitest failed before test cases ran: all 13 files hit a local D1 `applyD1Migrations` internal error (6 Dec 2026). |
| Claude and ChatGPT | prompts below | Claude: draft built over messages + submitted `WEB-AB733CC9` (19,300), rate limit rejected 5 of 25 calls (`claude.png`, `claude-2.png`); ChatGPT: draft built + submitted `WEB-B598CACE` (19,300), rate limit hit on call 19 (`chatgpt.png`, `chatgpt-2.png`) (6 Dec 2026) |

The rate limit is proven in a unit test with 25 truly simultaneous calls on
one object: exactly 20 pass.

## Before you can deploy

1. Neon: reuse the `step-10` branch. Step 11 adds no migration, so its schema
   is exactly step 10's (see the branch plan in step 9's NOTES.md).
2. `npx wrangler whoami`, then a new D1 `learn-mcp-step-11-auth` (apply
   migrations with `--remote`), KV `learn-mcp-step-11-settings` and two
   Hyperdrive configs for the `step-10` branch (`--caching-disabled`). Paste the
   ids over `REPLACE-WITH-STEP-11-...` in `wrangler.jsonc`. The Durable Object
   needs nothing created by hand: the deploy creates it from the migration.
3. A NEW `BETTER_AUTH_SECRET` (`.dev.vars` and `npx wrangler secret put`).
4. `npm install`, `npm test`, `npm run deploy`.

## Prompts to try in Claude and ChatGPT

1. "Start an order for City Mart in Karachi." → `add_to_draft`
2. In a NEW message: "Add 5 Packing Tape 48mm." Then: "Add 2 Insulated Cold Box 20L." → `add_to_draft`
3. "What's in my order so far?" → `view_draft`
4. "Submit it." → `submit_draft`; then "show my latest orders" shows the new order.
5. Rate limit: "Add 1 Packing Tape 48mm to my draft 25 times, one call each." Some clients
   run "parallel" calls one after another while the window slides, so ask for
   enough calls; the unit test proves the limit with truly simultaneous calls.
   Expect "Rate limit reached ... Wait N seconds".

Where to see it: Cloudflare dashboard → Workers & Pages → `learn-mcp-step-11`
→ Durable Objects (or Storage & Databases → Durable Objects) → `UserState`.

## Screenshots and tag

- Real `claude.png` and `chatgpt.png` in this folder showing a draft being
  built and submitted (and the rate-limit message if you can).
- Commit, then tag `step-11-done` in GitHub Desktop (History, right-click the
  commit, Create Tag…, then Push origin).

## To learn later (honest note)

All of the code in this step was drafted by Claude. Before I rely on it I must
understand and test it myself:

- What "one object per name" means, and why two simultaneous calls to the same
  object can't both read a stale count.
- Why the object name comes from the token (company AND user) and never from
  tool input, and what would go wrong with `user:<userId>` alone.
- How the alarm works, and what the object does when no requests arrive.
- Why submit_draft clears the draft only after the order is saved (and what
  happens if the clear fails after the save: the draft stays, so the user could
  submit twice; I should think about how to prevent that).

## 5-minute lesson

A Durable Object is a tiny server with its own storage that exists once per
name. Every request for the same name goes to the same object, one at a time,
so its numbers are always exact. We give each user in each company their own
object, named from the sign-in token. It keeps a draft order between messages
and counts write calls for a fair rate limit. Real orders still go to Neon;
the object only holds small, short-lived state, and an alarm cleans it up.

## Reflection (three lines, in your own words)

- What I learned: Durable Objects keep a user's draft between requests, and naming the object with both company and user IDs keeps that state scoped to the right tenant.
- What was hard and how I got past it: Understanding how the rate limit stays correct during simultaneous writes; the object handles each update in order, and the test checks 25 concurrent calls.
- What I will learn next on my own: I want to learn more about Durable Object alarms and how to make order submission safe to retry if saving or clearing a draft fails.
