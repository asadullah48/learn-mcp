# Stockroom Inventory eval results

- Run at: 2026-12-09T04:28:07.778Z
- Mode: `live`
- Model: `claude-opus-5-5`
- Part 1, tool choice: **0/27**
- Part 2, MCP connector (read-only prompts): **0/17**

| ID | Prompt | Expected | Got | Args | Widget | Choice | Connector |
|---|---|---|---|---|---|---|---|
| P01 | show me all our stock | `list_stock` | `(error)` | ok | stock-table.html | FAIL | FAIL (Messages API HTTP 400: {"type":"error","error":{"type":"inva) |
| P02 | what's running low? only show the low or out of stock items | `list_stock` | `(error)` | ok | stock-table.html | FAIL | FAIL (Messages API HTTP 400: {"type":"error","error":{"type":"inva) |
| P03 | how much packing tape do we have? | `list_stock` | `(error)` | ok | stock-table.html | FAIL | FAIL (Messages API HTTP 400: {"type":"error","error":{"type":"inva) |
| P04 | give me the inventory dashboard | `get_inventory_dashboard` | `(error)` | ok | kpi-dashboard.html | FAIL | FAIL (Messages API HTTP 400: {"type":"error","error":{"type":"inva) |
| P05 | what's our total stock value and how many items are out of s | `get_inventory_dashboard` | `(error)` | ok | kpi-dashboard.html | FAIL | FAIL (Messages API HTTP 400: {"type":"error","error":{"type":"inva) |
| P06 | who are our suppliers? | `list_suppliers` | `(error)` | ok | - | FAIL | FAIL (Messages API HTTP 400: {"type":"error","error":{"type":"inva) |
| P07 | help me reorder what's low | `open_reorder_form` | `(error)` | ok | reorder-form.html | FAIL | FAIL (Messages API HTTP 400: {"type":"error","error":{"type":"inva) |
| P08 | we sold 20 large cartons BOX-L today | `record_stock_movement` | `(error)` | ok | - | FAIL | not sent (write) |
| P09 | we received 50 rolls of TAPE-48 without a purchase order | `record_stock_movement` | `(error)` | ok | - | FAIL | not sent (write) |
| P10 | 3 ice packs ICE-PACK were damaged, write them off as an adju | `record_stock_movement` | `(error)` | ok | - | FAIL | not sent (write) |
| P11 | add a new product: SKU TWINE, jute twine, 40 rupees per roll | `add_product` | `(error)` | ok | - | FAIL | not sent (write) |
| P12 | add Faisalabad Textiles as a supplier, lead time 7 days | `add_supplier` | `(error)` | ok | - | FAIL | not sent (write) |
| P13 | order 100 TAPE-48 from Karachi Packaging | `create_purchase_order` | `(error)` | ok | po-card.html | FAIL | not sent (write) |
| P14 | show PO-0001 | `get_purchase_order` | `(error)` | ok | po-card.html | FAIL | FAIL (Messages API HTTP 400: {"type":"error","error":{"type":"inva) |
| P15 | which purchase orders are waiting for approval? | `list_purchase_orders` | `(error)` | ok | - | FAIL | FAIL (Messages API HTTP 400: {"type":"error","error":{"type":"inva) |
| P16 | what deliveries are we still waiting for? | `list_purchase_orders` | `(error)` | ok | - | FAIL | FAIL (Messages API HTTP 400: {"type":"error","error":{"type":"inva) |
| P17 | approve PO-0001 | `approve_purchase_order` | `(error)` | ok | - | FAIL | not sent (write) |
| P18 | reject PO-0002, too expensive | `reject_purchase_order` | `(error)` | ok | - | FAIL | not sent (write) |
| P19 | the goods for PO-0001 have arrived | `confirm_delivery` | `(error)` | ok | - | FAIL | not sent (write) |
| P20 | here is today's stock count: | `import_stock_count` | `(error)` | ok | - | FAIL | not sent (write) |
| P21 | did my stock count import finish? | `get_stock_count_status` | `(error)` | ok | - | FAIL | FAIL (Messages API HTTP 400: {"type":"error","error":{"type":"inva) |
| P22 | what currency and reminder period are we using? | `get_company_settings` | `(error)` | ok | - | FAIL | FAIL (Messages API HTTP 400: {"type":"error","error":{"type":"inva) |
| P23 | which company am I signed in to? | `list_my_companies` | `(error)` | ok | - | FAIL | FAIL (Messages API HTTP 400: {"type":"error","error":{"type":"inva) |
| P24 | who are the members of our company? | `list_company_members` | `(error)` | ok | - | FAIL | FAIL (Messages API HTTP 400: {"type":"error","error":{"type":"inva) |
| P25 | who won the cricket match yesterday? | `none` | `(error)` | ok | - | FAIL | FAIL (Messages API HTTP 400: {"type":"error","error":{"type":"inva) |
| P26 | show me the stock history: what came in and what went out re | `list_stock_movements` | `(error)` | ok | - | FAIL | FAIL (Messages API HTTP 400: {"type":"error","error":{"type":"inva) |
| P27 | list only the stock that went out (sales), newest first | `list_stock_movements` | `(error)` | ok | - | FAIL | FAIL (Messages API HTTP 400: {"type":"error","error":{"type":"inva) |

The manual passes in Claude and ChatGPT (widgets, confirmations, write prompts) are recorded in NOTES.md.
