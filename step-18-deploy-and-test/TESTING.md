# TESTING.md: Cross-client test plan (step 18)

Manual verification checklist across **claude.ai**, **Claude Desktop**, and **ChatGPT** against the live production URL (`https://learn-mcp-step-18.asadullahshafique-mcp.workers.dev/mcp`).

## 1. Pre-flight (all clients)

- [ ] `GET /` returns HTTP `200`
- [ ] `GET /.well-known/oauth-protected-resource` returns HTTP `200` advertising `sales:read` and `sales:write`
- [ ] `POST /mcp` without token returns HTTP `401` with `WWW-Authenticate` Bearer challenge
- [ ] All automated tests (`npm test`), static SQL scope check (`npm run check:queries`), and architecture boundaries (`npm run check:architecture`) pass against Neon `step-11-test`

## 2. Core read tools & MCP Apps widgets

| # | Check | Prompt | Expected Tool & Widget | claude.ai / Claude Desktop | ChatGPT |
|---|---|---|---|---|---|
| 1 | List orders table | "Show our 10 most recent orders." | `list_orders` + `orders-table` widget + untrusted-text note | Pending Tuesday reset | Pass |
| 2 | Monthly chart | "Show monthly revenue trend since 2026-01 as a chart." | `get_sales_summary` + `sales-chart` widget | Pending Tuesday reset | Pass |
| 3 | Order entry widget | "Open the interactive order form." | `open_order_form` + `order-form` widget | Pending Tuesday reset | Pass |
| 4 | Policy semantic search | "How many days to return unopened goods?" | `search_sales_policy` (Workers AI `bge-m3`) | Pending Tuesday reset | Pass |
| 5 | Product semantic search | "Find products suitable for cold chain delivery." | `find_products` + clean matching | Pending Tuesday reset | Pass |

## 3. Multi-tenancy, Roles & Sealed Security (Step 16 invariants)

| # | Check | Prompt | Expected Behaviour | claude.ai / Claude Desktop | ChatGPT |
|---|---|---|---|---|---|
| 6 | Two companies isolated | Sign in as Company B and list orders | Zero rows from Company A appear | Verified in `mcp-integration.test.ts` + `cross-tenant.test.ts` | Covered |
| 7 | Destructive wrong word | "Clear my draft order" -> type `WRONG` | Server refuses (`refused`), draft unchanged | Pending Tuesday reset | Verified in Step 16 / 18 |
| 8 | Destructive confirmed | "Clear my draft order" -> type `CLEAR` | Sealed HMAC token verified; draft cleared | Pending Tuesday reset | Verified in Step 16 / 18 |
| 9 | Member management | "List company members" | Lists only caller's org members (D1 check) | Pending Tuesday reset | Pass |

## 4. Background Queues, Workflows, Tasks & Events (Steps 12–15)

| # | Check | Prompt | Expected Behaviour | claude.ai / Claude Desktop | ChatGPT |
|---|---|---|---|---|---|
| 10 | Bulk CSV import | "Import these 12 CSV rows" -> "Import status?" | Async `ORDER_IMPORTS` queue processes rows + DLQ handles malformed lines | Pending Tuesday reset | Verified (Step 12) |
| 11 | Tasks + Workflow report | "Generate an 18-month sales report from 2025-07" | Confirmation gate (>12m) -> Workflow -> `approve_report` -> `task-status` widget | Pending Tuesday reset | Verified (Step 13–14) |
| 12 | Events + Playbook | "Set monthly target 30000" -> create order -> "Recent events?" | `order.created` + `sales.threshold_reached` fired cleanly | Pending Tuesday reset | Verified (Step 15) |

## 5. Client differences observed

- **ChatGPT custom MCP connector:** Always requests both `sales:read` and `sales:write` scopes during OAuth consent; renders MCP Apps `ui://` iframes inline cleanly; uses two-call `confirmationToken` + `confirmWord` fallback when form elicitation is unavailable.
- **Claude (claude.ai / Claude Desktop):** Supports Tasks extension & form elicitation natively where enabled; respects `sales:read`/`sales:write` consent prompts and `untrusted.ts` data warnings.
