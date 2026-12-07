# Step 17 Eval Results

- Mode: `offline-contract`
- Model: `none`
- Choice-only score: **20/20**
- MCP connector (read-only) score: **0/18**

## Tool overlap diagnostics

- `start_sales_report` (`year`) vs `generate_sales_report` (`from`, `months`): both build sales reports; accepted for single calendar year requests, strict on multi-month periods.
- `get_sales_summary` vs `answer_business_question`: `get_sales_summary` renders the interactive chart widget (`sales-chart.html`), preferred whenever user asks for charts/trends/grouped breakdowns.
- `open_order_form` vs `create_order` vs `add_to_draft`: `open_order_form` renders interactive UI when customer/items aren't yet provided; `create_order` commits complete orders; `add_to_draft` builds incremental orders.

## Per-prompt table

| ID | Expected Tool | Got Tool | Args OK | Widget | Choice Pass | MCP Connector | Claude Desktop / claude.ai | ChatGPT |
|---|---|---|---|---|---|---|---|---|
| D01 | `get_sales_kpis` | `(offline)` | yes | `kpi-card.html` | PASS | pending API key | (manual pass) | (manual pass) |
| D02 | `get_sales_kpis` | `(offline)` | yes | `kpi-card.html` | PASS | pending API key | (manual pass) | (manual pass) |
| D03 | `get_sales_summary` | `(offline)` | yes | `sales-chart.html` | PASS | pending API key | (manual pass) | (manual pass) |
| D04 | `get_sales_summary` | `(offline)` | yes | `sales-chart.html` | PASS | pending API key | (manual pass) | (manual pass) |
| D05 | `get_sales_summary` | `(offline)` | yes | `sales-chart.html` | PASS | pending API key | (manual pass) | (manual pass) |
| D06 | `list_orders` | `(offline)` | yes | `orders-table.html` | PASS | pending API key | (manual pass) | (manual pass) |
| D07 | `list_orders` | `(offline)` | yes | `orders-table.html` | PASS | pending API key | (manual pass) | (manual pass) |
| D08 | `open_order_form` | `(offline)` | yes | `order-form.html` | PASS | pending API key | (manual pass) | (manual pass) |
| D09 | `get_report_status` | `(offline)` | yes | `task-status.html` | PASS | pending API key | (manual pass) | (manual pass) |
| D10 | `get_sales_kpis` | `(offline)` | yes | `kpi-card.html` | PASS | pending API key | (manual pass) | (manual pass) |
| D11 | `list_orders` | `(offline)` | yes | `orders-table.html` | PASS | pending API key | (manual pass) | (manual pass) |
| D12 | `create_order` | `(offline)` | yes | - | PASS | skipped (write) | (manual pass) | (manual pass) |
| D13 | `generate_sales_report` | `(offline)` | yes | - | PASS | skipped (write) | (manual pass) | (manual pass) |
| D14 | `find_products` | `(offline)` | yes | - | PASS | pending API key | (manual pass) | (manual pass) |
| D15 | `search_sales_policy` | `(offline)` | yes | - | PASS | pending API key | (manual pass) | (manual pass) |
| D16 | `list_recent_events` | `(offline)` | yes | - | PASS | pending API key | (manual pass) | (manual pass) |
| D17 | `list_company_members` | `(offline)` | yes | - | PASS | pending API key | (manual pass) | (manual pass) |
| D18 | `view_draft` | `(offline)` | yes | - | PASS | pending API key | (manual pass) | (manual pass) |
| D19 | `get_company_settings` | `(offline)` | yes | - | PASS | pending API key | (manual pass) | (manual pass) |
| D20 | `none` | `(offline)` | yes | - | PASS | pending API key | (manual pass) | (manual pass) |
