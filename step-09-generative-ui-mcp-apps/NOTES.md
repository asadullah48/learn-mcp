Live MCP URL: https://learn-mcp-step-09.asadullah-mcp.workers.dev/mcp
Done when: (your words: what "done" means for this step)

# Step 09 notes: generative UI with MCP Apps

## What is here

Step 9 starts from a copy of step 8 (same tenancy, same 15 tools) and adds
three React widgets that render inside the chat, built only with the standard
`@modelcontextprotocol/ext-apps` APIs (nothing Claude-only or ChatGPT-only).

| Widget | Resource | Tool that shows it | What it calls back |
|---|---|---|---|
| OrdersTable | `ui://stockroom/orders-table.html` | `list_orders` | `list_orders` with the cursor ("Load more") |
| SalesChart | `ui://stockroom/sales-chart.html` | `get_sales_summary` | nothing (plain SVG bar chart) |
| OrderForm | `ui://stockroom/order-form.html` | `open_order_form` (new, read-only) | `create_order` ("Create order") |

Files:

- `widgets/`: the React code. `shared/useStockroomWidget.ts` is the one hook
  every widget uses (connects with `useApp`, applies the host's theme with
  `useHostStyles`, keeps the tool result). `shared/styles.css` uses the host's
  `--color-*` variables with light and dark fallbacks. One folder per widget.
- `widgets/vite.config.ts` and `scripts/build-widgets.mjs`: Vite bundles each
  widget into ONE self-contained HTML file (React, the SDK, code and CSS all
  inlined), because the chat app's sandbox blocks scripts from other sites.
  The script fails if a bundle loads anything from another site or grows past
  600 KB, then writes `src/widgets.generated.ts` (build output, not committed).
- `src/widgets.ts`: registers the three `ui://` resources with
  `registerAppResource` (MIME type `text/html;profile=mcp-app`).
- `src/server.ts`: `list_orders`, `get_sales_summary` and the new
  `open_order_form` use `registerAppTool` with `_meta.ui.resourceUri`. Their
  descriptions now say TABLE, CHART or ORDER FORM so the model picks the right
  one. Every tool still returns its text summary for chat apps without widgets.
- `src/sales.ts`: `formChoices()` (customers and products for the form, at most
  100 each, `org_id = $1`).
- `test/widgets.test.ts` (new) and two step 9 cases in
  `test/tenancy/cross-tenant.test.ts`.
- `TENANCY.md`: updated with the widgets and `open_order_form`.

New packages (pinned): `@modelcontextprotocol/ext-apps` 2.0.4, `react` and
`react-dom` 19.3.1; dev only: `vite` 8.3.8, `@vitejs/plugin-react` 6.3.0,
`vite-plugin-singlefile` 2.3.4, `@types/react` 19.3.3, `@types/react-dom` 19.3.0.

## Test results

| Where | Command | Result |
|---|---|---|
| Claude's sandbox, PostgreSQL 16 + pgvector, two databases | `npm test` | 11 files, **137 passed, 1 skipped (138)** |
| Claude's sandbox, no database | `npm test` | 7 files passed, 4 skipped; **41 passed, 97 skipped (138)** |
| Claude's sandbox | `npm run typecheck` | no errors (Worker and widgets) |
| Claude's sandbox | `npx wrangler deploy --dry-run` | builds; 5,223 KiB, 1,062 KiB gzipped |
| Your PC, no database | `npm test` | 7 files passed, 4 skipped; **41 passed, 97 skipped (138)** (Windows, 4 Dec 2026) |
| Claude and ChatGPT | manual checklist below | (fill in) |

The 1 skipped test with a database is the "database not connected" message,
which only runs without one. The 13 new tests: 11 in `widgets.test.ts`, plus
the order form case and `open_order_form` in the cross-tenant read-tool list.

## Before you can deploy (do these in order)

1. **Neon branch: reuse `step-08`.** Step 9 adds no migration, so its schema
   is exactly step 8's. It uses the `step-08` branch instead of a new one.
   Branch plan for steps 9 to 15 (decided 4 Dec 2026, to fit Neon's
   10-branch limit): step 9 reuses `step-08`, step 10 gets `step-10` (from
   `step-08`), step 11 reuses `step-10`, then `step-12`, `step-13`, `step-14`
   and `step-15` each come from the one before. A step shares a branch only
   when it adds no migration, so no graded step's branch ever changes schema.
2. **Cloudflare resources.** Run `npx wrangler whoami`, then:
   - `npx wrangler d1 create learn-mcp-step-09-auth`, then `npx wrangler d1 migrations apply learn-mcp-step-09-auth --remote`
   - `npx wrangler kv namespace create learn-mcp-step-09-settings`
   - Hyperdrive: nothing to create. Step 9 reuses step 8's two configs (same
     `step-08` branch, caching already off); their ids are already in `wrangler.jsonc`.
   Paste each id over the `REPLACE-WITH-STEP-09-...` placeholders in `wrangler.jsonc`.
3. **Secrets.** Make a NEW `BETTER_AUTH_SECRET` for step 9, put it in
   `.dev.vars` and run `npx wrangler secret put BETTER_AUTH_SECRET`.
4. **Data.** Copy `.env` from step 8 as it is (same `step-08` branch). No
   migration is needed.
5. `npm install`, `npm test`, then `npm run deploy`.

## Run, test, deploy

```
npm install
npm run build:widgets   # builds the three widgets (dev, test, typecheck and deploy run it for you)
npm run dev             # local Worker at http://localhost:8787/mcp
npm test
npm run deploy
```

## Prompts that should each show a different widget

- "Show me my latest orders." → `list_orders` → OrdersTable. Press **Load more**.
- "Chart my sales by month." → `get_sales_summary` → SalesChart.
- "I want to place a new order." → `open_order_form` → OrderForm. Pick a
  customer and two products, press **Create order**, then ask "show me my
  latest orders" and check the new WEB-... order is at the top.

## Test checklist (Claude web, Claude Desktop, ChatGPT)

For each client, connect the step 9 `/mcp` URL as a custom connector, sign in
as company A in one and company B in the other, then check:

- [ ] Rendering: each prompt above shows its widget, not only text
- [ ] Theming: switch the app between light and dark; text stays readable
- [ ] Callbacks: Load more adds rows; Create order saves and shows "Order saved"
- [ ] Error state: in the form, pick nothing and check the button stays off;
      ask for orders in a date range with no orders and check "No orders match"
- [ ] Tenant isolation: company A's form lists only A's customers, and B's only B's
- [ ] Text fallback: if a client shows no widget, the text answer is still useful
- [ ] Note any difference between clients here: (fill in)

## Screenshots and tag

- Save a real screenshot of a widget in Claude as `claude.png` and in ChatGPT as
  `chatgpt.png` in this folder. **The `claude.png` and `chatgpt.png` here now are
  copies of the step 8 screenshots** (Claude copied them by mistake); replace
  both before you tag.
- After you commit, tag `step-09-done` in GitHub Desktop (History, right-click
  the commit, Create Tag…, then Push origin).

## To learn later (honest note)

All of the code in this step was drafted by Claude, not typed by me. Before my
defence I must understand and test it myself:

- How a tool points at a widget (`_meta.ui.resourceUri`) and how the host reads
  the `ui://` resource and sends the tool result into the iframe (`ontoolresult`).
- Why `app.callServerTool` from the OrderForm is still safe: it goes through
  `/mcp` with my token, so `create_order` finds the company from the token, not
  from the form.
- Why the widget HTML must be a single file (the sandbox and its content
  security policy), and why the bundle is about 450 KB.
- What changes between Claude and ChatGPT (I still have to test this myself;
  nothing about real clients has been tested yet).
- Run `npm test` on my PC and fill in the table above with my own numbers.

## 5-minute lesson

A widget is just a small web page that the server ships as a resource with a
`ui://` address. The tool says "show my result in that page". The chat app
loads the page in a locked-down frame and hands it the tool's result. The page
can ask the chat app to call another tool, but that call goes back to the same
server with the same sign-in, so the server still decides which company's data
it sees. If the chat app can't show widgets, the tool's text answer still works.

## Reflection (three lines, in your own words)

- What I learned: A tool can return its usual text while also pointing the host to a `ui://` page, so chats with and without widget support can still use it.
- What was hard and how I got past it: The chat sandbox needs each widget in one self-contained HTML file, so I used the single-file Vite build and added checks for outside script loads and bundle size.
- What I will learn next on my own: I will trace how the MCP Apps host passes results and callbacks between the tool and widget, then compare real rendering in Claude and ChatGPT.
