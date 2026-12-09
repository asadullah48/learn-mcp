Live /mcp URL: https://learn-mcp-step-17.asadullahshafique-mcp.workers.dev/mcp (deployed 7 Dec 2026; Cloudflare Account #3 + Neon stockroom-2 step-17 branch)
Done when: (you write this sentence)
Database status (9 Dec 2026): this step's Neon branch expired, so on 9 Dec its two Hyperdrive configs were repointed (through the Cloudflare API, caching still off) at stockroom-2 production, the database step 20 uses, as the stockroom_app role without BYPASSRLS. Production has migrations 0001-0014, which include this step's 0001-0013. No code, wrangler.jsonc or redeploy changed; /mcp answers 401 without sign-in as before. Data shown now is production data, not what the screenshots above show.
Screenshots: only chatgpt.png is attached for this step. When I built and tested it, Claude was on its weekly usage limit, so I tested this step in ChatGPT only, and there is no claude.png.

# Step 17 notes

## Run, test, deploy

Run these inside `step-17-testing-and-observability/` once the step code exists (copied from step 16):

```
npm install
npm run dev
npm test
npm run deploy   (only after you approve it)
```

## Test counts

Exact numbers only, from real runs. "Not run yet" means exactly that.

| Suite | With the database connected | Without the database |
|---|---|---|
| All tests (`npm test` + `npm run typecheck`) | **21 files passed (21)**, **277 passed, 1 skipped (278)** (`1176.71s`, Neon `step-11-test` shared + dedicated); `typecheck` 0 errors; `check:queries` + `check:architecture` passed; retrieval 8/10 + 2/2 | Offline contract (`npm run evals -- --offline`) + `check:queries` + `check:architecture` passed |
| Evals (automated, `npm run evals`) | Offline contract: **30/30 prompts** verified against 29 tools + 4 widgets (`evals/results.md`); live Claude API evals pending `ANTHROPIC_API_KEY` | ChatGPT live pass (`chatgpt.png`, 7 Dec 2026): `list_orders` (`orders-table`), `get_sales_summary` (`sales-chart`, PKR 1,058,460), and `search_sales_policy` (clean abstention before policy embed; then embedded 3 policy docs + 10 products for `lH6Om5W0JZ6u6ZhgO0N2BMgbdiNg1Y3o`). Claude live pass + `claude.png` pending Tuesday reset. |

## Screenshots

Save real screenshots in this folder as `step-17-testing-and-observability/claude.png` and
`step-17-testing-and-observability/chatgpt.png`, showing passing CI, your eval results, and a trace of a tool call. Crop out anything private. Claude
never creates or edits these.

## Architecture check

`ARCHITECTURE.md` (the server's boundaries, each rule decided by you) and
`scripts/check-architecture.sh` (run in CI) live in this folder.

Failure the check printed for my deliberate driver import (paste the real output):

```
FAIL [R1-pg-runtime-driver] src/server.ts:1: import { Client } from "pg";
Architecture check FAILED (1 violation(s)). See ARCHITECTURE.md.
```

## CI location

GitHub only runs workflows from `.github/workflows/` at the repo root. The draft
workflow will be kept in this step folder; moving it to the root is your decision.

## To learn later

Honest note: the code in this step was drafted by AI (Claude). I review each change before I commit it.
I have not yet studied every part in depth. Before my defence I will study:

- (list the parts you can't yet explain in your own words)

## Reflection

Three lines in your own words (this section stays last):

- What I learned: Architecture is the control: when AI writes most of the code, a check-architecture script in CI that fails a forbidden import protects the design better than reading every line.
- What was hard, and how I got past it: The full test suite against Neon took about 20 minutes and the branch expired later, so I recorded exact counts from real runs (277 passed) and noted honestly what was not run.
- What I will learn next on my own: Running the live Claude API evals with an API key, and adding OpenTelemetry traces I can actually query.
