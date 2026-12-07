# Step 17 Eval Results

- Mode: `offline-contract`
- Model: `none`
- Choice-only score: **30/30**
- MCP connector (read-only) score: **0/17**

## Tool overlap diagnostics

- `start_sales_report` (`year`) vs `generate_sales_report` (`from`, `months`): both build sales reports; accepted for single calendar year requests, strict on multi-month periods.
- `get_sales_summary` vs `answer_business_question`: `get_sales_summary` renders the interactive chart widget (`sales-chart.html`), preferred whenever user asks for charts/trends/grouped breakdowns.
- `open_order_form` vs `create_order` vs `add_to_draft`: `open_order_form` renders interactive UI when customer/items aren't yet provided; `create_order` commits complete orders; `add_to_draft` builds incremental orders.

## Per-prompt table

| ID | Expected Tool | Got Tool | Args OK | Widget | Choice Pass | MCP Connector | Claude Desktop / claude.ai | ChatGPT |
|---|---|---|---|---|---|---|---|---|
| E01 | `list_orders` | `(offline)` | yes | `orders-table.html` | PASS | pending API key | (manual pass) | PASS (`orders-table`, 5 orders) |
| E02 | `get_sales_summary` | `(offline)` | yes | `sales-chart.html` | PASS | pending API key | (manual pass) | PASS (`sales-chart`, PKR 1,058,460) |
| E03 | `get_sales_summary` | `(offline)` | yes | `sales-chart.html` | PASS | pending API key | (manual pass) | (manual pass) |
| E04 | `open_order_form` | `(offline)` | yes | `order-form.html` | PASS | pending API key | (manual pass) | (manual pass) |
| E05 | `create_order` | `(offline)` | yes | - | PASS | skipped (write) | (manual pass) | (manual pass) |
| E06 | `add_to_draft` | `(offline)` | yes | - | PASS | skipped (write) | (manual pass) | (manual pass) |
| E07 | `view_draft` | `(offline)` | yes | - | PASS | pending API key | (manual pass) | (manual pass) |
| E08 | `submit_draft` | `(offline)` | yes | - | PASS | skipped (write) | (manual pass) | (manual pass) |
| E09 | `clear_draft` | `(offline)` | yes | - | PASS | skipped (write) | (manual pass) | (manual pass) |
| E10 | `compare_designs` | `(offline)` | yes | - | PASS | pending API key | (manual pass) | (manual pass) |
| E11 | `describe_schema` | `(offline)` | yes | - | PASS | pending API key | (manual pass) | (manual pass) |
| E12 | `search_sales_policy` | `(offline)` | yes | - | PASS | pending API key | (manual pass) | PASS (clean abstention -> policy embedded) |
| E13 | `find_products` | `(offline)` | yes | - | PASS | pending API key | (manual pass) | (manual pass) |
| E14 | `add_policy_document` | `(offline)` | yes | - | PASS | skipped (write) | (manual pass) | (manual pass) |
| E15 | `get_company_playbook` | `(offline)` | yes | - | PASS | pending API key | (manual pass) | (manual pass) |
| E16 | `update_company_playbook` | `(offline)` | yes | - | PASS | skipped (write) | (manual pass) | (manual pass) |
| E17 | `get_company_settings` | `(offline)` | yes | - | PASS | pending API key | (manual pass) | (manual pass) |
| E18 | `update_company_settings` | `(offline)` | yes | - | PASS | skipped (write) | (manual pass) | (manual pass) |
| E19 | `list_company_members` | `(offline)` | yes | - | PASS | pending API key | (manual pass) | (manual pass) |
| E20 | `list_my_companies` | `(offline)` | yes | - | PASS | pending API key | (manual pass) | (manual pass) |
| E21 | `invite_member` | `(offline)` | yes | - | PASS | skipped (write) | (manual pass) | (manual pass) |
| E22 | `remove_member` | `(offline)` | yes | - | PASS | skipped (write) | (manual pass) | (manual pass) |
| E23 | `bulk_import_orders` | `(offline)` | yes | - | PASS | skipped (write) | (manual pass) | (manual pass) |
| E24 | `get_import_status` | `(offline)` | yes | - | PASS | pending API key | (manual pass) | (manual pass) |
| E25 | `start_sales_report` | `(offline)` | yes | - | PASS | skipped (write) | (manual pass) | (manual pass) |
| E26 | `generate_sales_report` | `(offline)` | yes | - | PASS | skipped (write) | (manual pass) | (manual pass) |
| E27 | `get_report_status` | `(offline)` | yes | `task-status.html` | PASS | pending API key | (manual pass) | (manual pass) |
| E28 | `approve_report` | `(offline)` | yes | - | PASS | skipped (write) | (manual pass) | (manual pass) |
| E29 | `list_recent_events` | `(offline)` | yes | - | PASS | pending API key | (manual pass) | (manual pass) |
| E30 | `none` | `(offline)` | yes | - | PASS | pending API key | (manual pass) | (manual pass) |
