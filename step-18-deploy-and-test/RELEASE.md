# RELEASE.md: Release, Rollout, and Rollback Checklist (step 18)

Operational runbook for safely promoting `learn-mcp-step-18` versions on Cloudflare Workers.

## 1. Pre-release gate (CI + checks)

Every release must pass `.github/workflows/cd.yml` before traffic shifts:
1. `npm run typecheck` (`0` errors, TypeScript 7.0.2)
2. `npm run check:queries` (every SQL query scoped by `org_id = $1`)
3. `npm run check:architecture` (R1–R6 boundaries clean)
4. `npm run eval:retrieval` (`>= 8/10` top-3, `2/2` abstentions)
5. `npm run evals -- --offline` (30/30 eval prompt contract valid)
6. `npx vitest run` (all unit, Worker runtime, MCP integration, and cross-tenant isolation tests pass)
7. D1 and Neon schema migrations (`npm run migrate:all`, `wrangler d1 migrations apply ... --remote`) must be additive and backward-compatible with the prior live Worker version so rollbacks never break SQL queries.

## 2. Staged rollout using Worker Versions

```bash
# 1. Build and upload a new candidate version without shifting 100% traffic yet:
npm run release:upload

# 2. Shift 10% traffic first (or 100% after smoke checks):
npx wrangler versions deploy <VERSION_ID>@10 <PREVIOUS_VERSION_ID>@90

# 3. Monitor Workers Logs & Traces for 5-10 minutes, then promote to 100%:
npx wrangler versions deploy <VERSION_ID>@100
```

## 3. Instant Rollback

If error rates (`type = "span" AND ok = false` or `outcome = "threw"` or HTTP `5xx`) spike after deploy:

```bash
# Immediate one-command rollback to the previous active Worker deployment:
npm run release:rollback
# (or: npx wrangler rollback <TARGET_VERSION_ID> --message "Rollback due to ...")
```

## 4. Post-release observability verification

1. Filter Workers Logs for `type = "http"` and confirm `status = 200` on `/mcp`.
2. Filter `type = "audit"` and verify `outcome = "ok"` across `list_orders`, `get_sales_summary`, and write tools, with zero `outcome = "threw"`.
3. Filter `type = "span"` and verify `db.transaction` p95 latency stays under normal Neon bounds and `ok = true`.
4. Check Queues (`learn-mcp-step-18-order-imports-dlq` and `learn-mcp-step-18-events-dlq`) remain empty.

## 5. Verified Practice Rollback (7 Dec 2026)

- Candidate version deployed: `9d3fa58d-4c4c-4672-b2e1-9143d77e74f1` (`Step 18 release candidate v2`)
- Executed `wrangler rollback --yes --message "Step 18 practice rollback drill"`
- Restored 100% traffic cleanly to prior secret-bearing version `328087f1-bcbd-4f0f-b04b-07d0ba92cd0d`
- Verified live HTTP endpoints after rollback: `/` (`200`), `/.well-known/oauth-protected-resource` (`200`), `/mcp` (`401`)
