Live /mcp URL: https://learn-mcp-step-16.asadullah-shafique.workers.dev/mcp (deployed 7 Dec 2026; Cloudflare Account #2 + Neon stockroom-2 step-16 branch)
Done when: (you write this sentence)
Database status (9 Dec 2026): a read-only check found that the database logins in this step's .env no longer work on its Neon branch (most likely the free plan's branch expiry). The code, tests and screenshots above are from when the step was built and graded; the live server cannot reach its data until the branch is restored.
Screenshots: only chatgpt.png is attached for this step. When I built and tested it, Claude was on its weekly usage limit, so I tested this step in ChatGPT only, and there is no claude.png.

# Step 16 notes: security hardening

## What changed from step 15

Step 16 starts from a copy of step 15 (renamed to `learn-mcp-step-16` everywhere:
Worker, package, server name, queues, Workflow, D1, KV, Hyperdrive placeholders).
The threat model, every fix and the test for each is in `SECURITY.md`.

- **Sealed confirmations with the SDK codec.** `src/security/confirmation.ts`
  uses MCP SDK v2's `createRequestStateCodec`. Our `bind` puts in the company
  and user from the verified token; the signed payload holds the purpose, tool
  name, a hash of the arguments and the word to type; expiry 5 minutes.
  `src/security/confirm-tool.ts` runs the flow for every destructive tool:
  a form elicitation when the client supports it, otherwise the two-call
  fallback (`confirmationToken` + `confirmWord`). The plain `confirm: true`
  flag of step 15 is gone.
- **Destructive tools:** `remove_member` (type the email) and `clear_draft`
  (type `CLEAR`).
- **Scopes per tool:** `sales:read` for read-only tools, `sales:write` for
  the rest, with the SDK's `requireScopes` (`src/security/scopes.ts`). The
  admin role is still checked in D1 on every request.
- **Untrusted text:** results that carry names written by outsiders say so
  (`src/security/untrusted.ts`).
- **Audit log:** one JSON line per tool call, without arguments or results
  (`src/security/audit.ts`).
- **No new migration.** Step 16 SHARES the step-15 Neon branch, because the
  free plan's 10 branches are all used (your decision, 4 Dec 2026). Step 16
  only reads and writes the tables step 15 already has, so step 15 keeps working.

## Set up (by hand, in your terminal, inside this folder)

Run `npx wrangler whoami` first. Each command creates something in YOUR
Cloudflare account; paste the id it prints into `wrangler.jsonc` where it says
`REPLACE-WITH-STEP-16-...`.

```
npm install
npx wrangler d1 create learn-mcp-step-16-auth
npx wrangler d1 migrations apply learn-mcp-step-16-auth --remote
npx wrangler kv namespace create learn-mcp-step-16-settings
npx wrangler queues create learn-mcp-step-16-order-imports
npx wrangler queues create learn-mcp-step-16-order-imports-dlq
npx wrangler queues create learn-mcp-step-16-events
npx wrangler queues create learn-mcp-step-16-events-dlq
```

- Hyperdrive: create two configs with `--caching-disabled`, pointing at the
  SAME step-15 branch as step 15 (connector role `stockroom_app`), as in
  `wrangler.jsonc`.
- If your account already has the free plan's 10 D1 databases, stop and read
  `docs/costs-and-cleanup.md` before creating another.
- Copy `.dev.vars.example` to `.dev.vars` and make NEW values for
  `BETTER_AUTH_SECRET` and `CONFIRM_HMAC_KEY` (the commands are in the file).
- Production secrets: `npx wrangler secret put BETTER_AUTH_SECRET` and
  `npx wrangler secret put CONFIRM_HMAC_KEY`. Without `CONFIRM_HMAC_KEY` the
  destructive tools refuse (fail closed).

Then `npm run dev`, `npm test`, and `npm run deploy` only when you decide to.

## Test counts

Exact numbers from real runs. "Not run yet" means exactly that.

| Where | Command | Result |
|---|---|---|
| Claude's cloud copy, PostgreSQL 16 + pgvector, two databases, 4 Dec 2026 | `npm test` | 19 files, **267 passed, 1 skipped (268)** |
| Claude's cloud copy, no database, 4 Dec 2026 | `npm test` | 15 files passed, 4 skipped; **123 passed, 145 skipped (268)** |
| Claude's cloud copy | `npm run typecheck` (TypeScript 7.0.2) | no errors |
| Claude's cloud copy | `npm run check:queries` | passed |
| Claude's cloud copy | `npx wrangler deploy --dry-run` | builds; 5,871 KiB, 1,242 KiB gzipped |
| Your PC, Neon `step-11-test` (shared + dedicated) | `npm test` + `npm run typecheck` | 0 type errors; `check:queries` passed; retrieval 8/10 + 2/2 abstentions; Vitest: 19 files passed (19), **267 passed, 1 skipped (268)** (`1130.42s`) |
| Claude and ChatGPT | manual checks below | ChatGPT (`chatgpt.png`, 7 Dec 2026): `list_orders` returned 20 saved orders with untrusted-text note; `clear_draft` refused wrong confirmation word (`WRONG`) without changing draft, then accepted `CLEAR` and emptied draft. Claude live testing + `claude.png` pending Tuesday reset. |

New in step 16: `test/confirmation.test.ts` (21 unit tests, no database) and
`test/security.test.ts` (22 tests: 20 without a database, 2 with it).
Baseline before any step 16 change (the step 15 code, same machine): 224
passed + 1 skipped with the database, 82 passed without.

The cloud copy installed packages with `npm ci` from the committed lockfile.
`npm run test` also runs the retrieval eval: found 8 of 10, abstained 2 of 2,
the same as the step 15 baseline (the two "FAIL [a]" lines it prints are the
two questions the offline test embedder misses; the check still passes).

## Manual check in Claude and ChatGPT (after deploy)

1. Connect the server. When asked, grant all requested access (it should list
   `sales:read` and `sales:write`). If writes fail with "insufficient_scope",
   write that down: it means the client did not ask for `sales:write`.
2. Ask: "Show my orders." The answer should start with the untrusted-text note.
3. Ask: "Clear my draft order." Claude should show a form asking you to type
   CLEAR (or, in a client without forms, ask you to type CLEAR in the chat).
   Type something else first: nothing should change.
4. As an admin, ask to remove a test member. You must type their email.

## Screenshots

Save real screenshots in this folder as `claude.png` and `chatgpt.png`,
showing a refused request (wrong token or another user's data) and the
injection test passing, plus the server still working. Crop out anything
private. Claude never creates or edits these.

## To learn later (honest note)

The code in this step was drafted by AI (Claude). I review each change before
I commit it. Before my defence I must understand, in my own words:

- What `createRequestStateCodec` checks (signature, expiry, bind) and what our
  code checks after it (purpose, tool, argument hash, typed word).
- Why the company and user go in `bind` but the tool and arguments go in the
  payload.
- Why a missing `CONFIRM_HMAC_KEY` must make the tools refuse, not skip the check.
- The difference between a scope (what the client may do) and a role (what
  the user may do), and why both are checked.
- How `requireScopesForEveryTool` and `auditEveryTool` wrap `registerTool`.
- Known gaps: confirmations are not single-use within 5 minutes (R5); scopes
  are not yet tried with real Claude and ChatGPT; the audit log is log lines,
  not a table.

## Reflection

Three lines in your own words (this section stays last):

- What I learned: Security has to fail closed: destructive tools now need a sealed confirmation bound to my company, user, tool and arguments, and without CONFIRM_HMAC_KEY they refuse instead of running.
- What was hard, and how I got past it: Clients without elicitation broke the confirm flow, so I added the two-call fallback (confirmationToken + typed word) and tested that a wrong word (WRONG) changes nothing in ChatGPT.
- What I will learn next on my own: Scope design beyond read/write (per-tool scopes for admin actions) and how to review an audit log for abuse patterns.
