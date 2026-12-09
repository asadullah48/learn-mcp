Live MCP URL: https://learn-mcp-step-08.asadullah-mcp.workers.dev/mcp
Done when: I consider this step done when policy search cites the right company rule or abstains, product search finds relevant items, each company stays in its assigned database, and the retrieval workflow passes its baseline and tests.
Database status (9 Dec 2026): a read-only check found that the database logins in this step's .env no longer work on its Neon branch (most likely the free plan's branch expiry). The code, tests and screenshots above are from when the step was built and graded; the live server cannot reach its data until the branch is restored.

# Step 08 notes: search by meaning with pgvector

## What is here

- `db/migrations/0008_pgvector_policies.sql`: the `vector` extension,
  `policy_documents` and `policy_passages` (one row per numbered rule, with a
  `vector(1024)` embedding), `products.description_embedding`, HNSW cosine
  indexes, grants to `stockroom_app`, and **forced RLS** on both new tables.
- `src/retrieval.ts`: the plain parts (no imports): `splitRules`,
  `checkVectors`, the offline test embedder, thresholds and limits.
- `src/embed.ts`: `embed(env, texts)`: bge-m3 (`@cf/baai/bge-m3`) through the
  Worker's `AI` binding, or the test embedder when `EMBEDDER = "test"`.
- `src/policies.ts`: `searchPolicy`, `findProducts`, `addPolicyDocument`.
  Every query runs in `forTenant()` AND filters `org_id = $1`.
- `policies/`: sample sales policies for two companies (A: discounts up to
  15%; B: up to 10%, a hospital rule, 60-day terms for government hospitals).
- `evals/retrieval.json` (12 questions, 2 that must abstain) and
  `evals/baseline.json`; `scripts/eval-retrieval.mjs` (`--real`, `--sweep`).
- `scripts/embed.mjs` (`npm run embed`), `scripts/explain-search.mjs`
  (`npm run explain:search`).
- `.github/workflows/step-08-retrieval.yml` (repo root): typecheck, query
  scope check, retrieval eval and tests on every push that touches this step.
- `TENANCY.md`: updated with the new places company data lives.

Tools (15): the 12 from step 7, plus
- `search_sales_policy` (read-only): answers with the rule it found, cited as
  "(document, rule N)", or **abstains** below the threshold.
- `find_products` (read-only): products whose description is nearest to a need.
- `add_policy_document` (admin only): adds or replaces a policy; one passage
  per rule; the old version stays if anything fails.

## Test results

| Where | Command | Result |
|---|---|---|
| Sandbox, PostgreSQL 16 + pgvector, two databases | `npm test` | 10 files, **124 passed, 1 skipped (125)** |
| Sandbox, no database | `npm test` | **34 passed, 91 skipped (125)** |
| Sandbox | `npm run typecheck` | no errors |
| My Windows PC, no database | `npm test` | **34 passed, 91 skipped (125)**, 4 Dec 2026 |
| GitHub Actions | step-08 retrieval workflow | **passed** on 02e6de6, 4 Dec 2026: https://github.com/asadullah48/learn-mcp/actions/runs/47283604288 |

The 1 skipped test with a database is the "database not connected" message,
which only runs without one.

## Retrieval eval

12 questions: 10 should find a rule in the top 3, 2 should abstain (a wifi
password, a cricket match).

| Embedder | Threshold | Found in top 3 | Abstained | Where |
|---|---|---|---|---|
| test (word counts, offline) | 0.20 | 8/10 | 2/2 | sandbox and CI |
| bge-m3 (Workers AI) | **0.50** | **10/10** | **2/2** | my PC, `npm run eval:retrieval -- --real --sweep`, 4 Dec 2026 |

The test embedder misses 2 questions because it only counts shared words:
"send back ice packs" does not share "returned" with the cold-chain rule, so
a discount rule wins, and "extra charge when ... pays late" shares little with
"charged a late fee". A meaning model should get these. That is why the real
threshold is tuned with bge-m3, not with the test embedder.

Test embedder sweep (sandbox):

```
0.20  found 8/10  abstained 2/2   <- chosen
0.30  found 7/10  abstained 2/2
0.40  found 5/10  abstained 2/2
0.50  found 3/10  abstained 2/2
0.65  found 0/10  abstained 2/2
```

Real bge-m3 sweep (my PC, 4 Dec 2026):

```
0.35  found 10/10  abstained 0/2   (too low: answers the wifi and cricket questions)
0.40  found 10/10  abstained 2/2
0.50  found 10/10  abstained 2/2   <- chosen
0.65  found 10/10  abstained 2/2
0.70  found  9/10  abstained 2/2
0.75  found  7/10  abstained 2/2
```

Why 0.50: the off-topic questions scored at most 0.378, and the lowest correct
answer scored 0.678. Any value from 0.40 to 0.65 works on this set; 0.50 sits
near the middle, so it has room on both sides. The baseline for bge-m3 is now
found 10, abstained 2, so a change that makes retrieval worse fails the eval.
bge-m3 also got the 2 questions the word-count test embedder missed.

## How the search runs (EXPLAIN)

`npm run explain:search -- <org-id>` in the sandbox (pgvector 0.6.0, sample
data): **Bitmap Index Scan on policy_passages_pkey** (the `org_id` filter),
then an exact **Sort** by cosine distance, then **Limit 3**. About 0.12 ms.

So at this size Postgres does not use the HNSW index: one company has 15 to 16
passages, and an exact sort is faster and always correct. HNSW matters for
big tables. Known limit: an HNSW scan filtered after the index can return
fewer than 3 rows on a large shared table (pgvector 0.8's iterative scan
fixes this). It can never return another company's rows, because RLS and the
`org_id` filter still apply.

Neon run (branch step-08, pgvector 0.8.7, 4 Dec 2026), the same plan on both
databases: Bitmap Index Scan on `policy_passages_pkey` (org_id) -> top-N
heapsort by cosine distance -> Limit 3. Company A (shared): 0.29 ms. Company
B (dedicated): 16.4 ms (cold cache: 12 blocks read from disk).

## Cost

- Each rule is short (about 20 to 40 tokens). 1,000 passages is roughly
  30,000 tokens to embed once. Each search embeds one question (about 15 tokens).
- Price: not checked yet. Look up `@cf/baai/bge-m3` on the Workers AI pricing
  page; this step's whole setup embedded only 30 rules, 20 products and the eval questions.
- Storage: 1,024 floats x 4 bytes = about 4 KB per passage, so 1,000 passages
  is about 4 MB plus the index.

## Hybrid search (not built)

Meaning search can miss exact words such as a product code or "SO-1042".
A hybrid search adds Postgres full-text search (`tsvector`) and merges the two
ranked lists (for example reciprocal rank fusion). I would add it when
customers search by codes, not for policy questions.

## Tenant isolation

- Company A (shared tier) and company B (dedicated database) get different
  answers to the same question (A: 15%, B: 10%), and B's secret rule never
  reaches A (`test/tenancy/search.test.ts`).
- The search queries still return only one company with RLS turned off
  (`test/query-scope.test.ts`).
- The question is embedded before the database transaction opens, and only
  text goes to Workers AI, never an org id.

## Which database did each company reach?

Company A = `0x5DxfgkOYfWwhbgBPnMy218mNV6oJoo` (shared tier, ChatGPT).
Company B = `bv48QI4nWza7jsQk3yFpNkto4WLKhoqI` (dedicated tier, Claude).
Counted as the owner on Neon branch step-08, 4 Dec 2026:

| Database | A: orders / passages / embedded products | B: orders / passages / embedded products |
|---|---|---|
| `neondb` (shared) | 48 / 15 / 10 | 0 / 0 / 0 |
| `stockroom_enterprise` (dedicated) | 0 / 0 / 0 | 48 / 15 / 10 |

Live check from Claude as B: "biggest discount without approval" returned
(discounts, rule 1): up to 10%, similarity 0.756. A's rule says 15%.

## Screenshots

Same three prompts in both clients, 4 Dec 2026:

- `claude.png`: company B (dedicated). Discount: **10%** (discounts, rule 1),
  with rules 2 and 4. Wifi password: abstained ("the policies don't cover
  this"). Vaccines: Insulated Cold Box 20L, Gel Ice Pack, thermometer.
- `chatgpt.png`: company A (shared). Discount: **15%** (discounts, rule 1).
  Wifi password: abstained. Vaccines: Insulated Cold Box 20L.

The same question gives each company its own rule, and neither sees the
other's.

## Defence video (milestone 2)

Recording link: https://youtu.be/Kzd2GhwyRRE (unlisted, 2:56): `search_sales_policy` end to end, and why company B lives only in the dedicated `stockroom_enterprise` database.

## To learn later

Honest note: the code in this step was drafted by Claude, and I reviewed and
ran it. Things I want to understand better in my own words:

- Why the question and the passages must use the same embedding model.
- What cosine similarity means, and why a threshold lets the tool abstain.
- When Postgres uses the HNSW index and when it sorts exactly.
- Why one passage per rule gives better citations than big chunks.

## Reflection

What I learned: A question and each policy rule are embedded, ranked by meaning, and returned with a source citation only when the match reaches the chosen threshold.
What was hard: I had to tune retrieval so it found relevant paraphrases without answering unrelated questions; comparing bge-m3 with the offline embedder gave me a measured threshold and baseline.
What I would do differently: I would study embedding and cosine scores earlier, then check the threshold against more real questions before calling retrieval reliable.
