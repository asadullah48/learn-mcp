Live /mcp URL: https://learn-mcp-step-19.asadullahshafique-mcp.workers.dev/mcp (deployed 7 Dec 2026; Cloudflare Account #3 + Neon stockroom-2 step-19 branch)
Done when: (you write this sentence)
Database status (9 Dec 2026): this step's Neon branch expired, so on 9 Dec its two Hyperdrive configs were repointed (through the Cloudflare API, caching still off) at stockroom-2 production, the database step 20 uses, as the stockroom_app role without BYPASSRLS. Production has migrations 0001-0014, which include this step's 0001-0013. No code, wrangler.jsonc or redeploy changed; /mcp answers 401 without sign-in as before. Data shown now is production data, not what the screenshots above show.
Screenshots: only chatgpt.png is attached for this step. When I built and tested it, Claude was on its weekly usage limit, so I tested this step in ChatGPT only, and there is no claude.png.

# Step 19 notes

## Run, test, deploy

Run these inside `step-19-generative-ui-dashboard/` once the step code exists (copied from step 18):

```
npm install
npm run dev
npm test
npm run deploy   (only after you approve it)
```

## Test counts

Exact numbers only, from real runs. "Not run yet" means exactly that.

| Suite | With the database connected | Without the database |
|-------|-----------------------------|----------------------|
| All tests | 22 files passed (22); **281 passed, 1 skipped (282)**, 0 failed. Test database: Neon `stockroom-2` branch `test-db` (shared + dedicated `stockroom_enterprise`). Windows, 2 workers, 1,233 s, 8 Dec 2026. The 1 skip is the "database not connected" test, which only runs without a database. Retrieval at or above baseline (found 8, abstained 2); query-scope and architecture checks passed | not run yet |
| 20-prompt dashboard eval | Offline contract: **20/20 prompts** verified against 30 tools + 5 UI widgets (`evals/dashboard.json`) | ChatGPT live pass (`chatgpt.png`, 7 Dec 2026): two distinct intents rendered two different widgets (`get_sales_kpis` → `kpi-card`, PKR 1,058,460 across 43 orders, AOV PKR 24,615.35, +1079.9%; `get_sales_summary` → `sales-chart` by product). Claude live pass + `claude.png` pending Tuesday reset. |

## Screenshots

Save real screenshots in this folder as `step-19-generative-ui-dashboard/claude.png` and
`step-19-generative-ui-dashboard/chatgpt.png`, showing two different intents producing two different dashboard widgets. Crop out anything private. Claude
never creates or edits these.

## Where generative UI worked, and where a fixed UI would be better

## Where generative UI worked, and where a fixed UI would be better

- **Where generative UI works well:** open-ended executive questions ("how did we do last quarter?", "chart revenue by product", "check my recent orders") where the user prefers not to click through multi-tab menus, and the model picks `get_sales_kpis` (`kpi-card.html`), `get_sales_summary` (`sales-chart.html`), or `list_orders` (`orders-table.html`) directly and narrates the numbers alongside the rendered widget.
- **Where a fixed / approved-parts UI is better:** deterministic multi-line transactional entry (`open_order_form` → `order-form.html` with server-verified product/customer dropdowns), destructive confirmations (`clear_draft` / `remove_member` with HMAC-sealed word prompts), and long-running workflow tracking (`task-status.html`) where layout consistency, validation, and security gates matter more than freeform composition.

## To learn later

Honest note: the code in this step was drafted by AI (Claude). I review each change before I commit it.
I have not yet studied every part in depth. Before my defence I will study:

- (list the parts you can't yet explain in your own words)

## Reflection

Three lines in your own words (this section stays last):

- What I learned: Generative UI fits open questions ("how did we do last quarter?") where the model picks the widget, but forms and destructive confirmations are safer as fixed, approved parts.
- What was hard, and how I got past it: Keeping widget payloads small and making two different intents render two different widgets; I checked it with a 20-prompt offline eval and a live ChatGPT pass.
- What I will learn next on my own: Host theming and accessibility for widgets, and measuring which dashboard views users actually use.
