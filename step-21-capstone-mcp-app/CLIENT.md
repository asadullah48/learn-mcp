# CLIENT.md: Stockroom Inventory for Abdul Samad

The client is **Abdul Samad**, a real business owner and a customer of my own
stitching unit. I (Asadullah) am the builder only: the answers and the
acceptance tests below come from him, in his words. Nothing here is made up:
a section stays empty until it has happened.

## 1. Discovery notes

- Date, who, how: answers received 8–9 Dec 2026 from Abdul Samad. How: _(fill in: visit, call or WhatsApp)_
- What his business does, how many staff: _(fill in, in one line)_
- His answers, word for word:

> **1. What stock do you track?**
> I track thread cones, labels, stickers, poly bags, cartons, packing tape, and other packaging materials used in daily operations.
>
> **2. Who counts the stock, and how often?**
> My store assistant checks stock every week, and I review the stock position myself at the end of each month.
>
> **3. Who approves buying new stock?**
> Staff members can inform me when stock is running low, but I make the final decision and approve all purchases.
>
> **4. What goes wrong today?**
> We currently maintain records manually. Sometimes we discover shortages too late, which delays work. It is also difficult to know the exact stock balance without physically checking the inventory.
>
> **5. Who are 2–3 of your real suppliers?**
> Bismillah Packaging, Karachi Poly Bag Centre, United Carton Suppliers.
>
> **Additional comments:**
> I would like a system that gives low-stock alerts, maintains stock history, and helps me track incoming and outgoing inventory more accurately.

- Which phone or computer, and Claude or ChatGPT: _(fill in)_

### How his needs map to the app

| He asked for | In the app |
|---|---|
| Know the exact stock balance without a physical check | `list_stock` (stock table widget), `get_inventory_dashboard` |
| Low-stock alerts | Low and out status in `list_stock` (`low_only`) and the dashboard's "needs attention" list. Shown inside Claude or ChatGPT only: **no email or SMS is sent** |
| Stock history, incoming and outgoing | `list_stock_movements` (added after this interview), `record_stock_movement`, `confirm_delivery` |
| Staff tell him, he approves all purchases | Staff (Member) create a purchase order; only he (Admin) can approve or reject it (the PO approval Workflow) |
| Store assistant's weekly check | `import_stock_count` (CSV stock count through a Queue); he is the Admin who starts the import |
| His suppliers | `list_suppliers`; the demo data uses his three supplier names |

## 2. Proposal (one page)

- **Problem, in his words:** "We currently maintain records manually. Sometimes we discover shortages too late, which delays work."
- **What we will deliver:** stock levels and stock history (in and out), suppliers, purchase orders with his approval and delivery reminders, weekly CSV stock counts, a dashboard, all inside Claude and ChatGPT.
- **Out of scope:** emailing or messaging suppliers, low-stock alerts by email or SMS, accounting and invoices, barcode scanning, more than one store.
- **Timeline:** _(fill in)_

## 3. Price

- Running costs behind it (from NOTES.md): _(fill in after deploy)_
- Price offered: _(fill in)_
- His reaction: _(fill in)_

## 4. Live demo notes

- Date, who: _(fill in)_
- What he tried:
- What he liked:
- What confused him:
- Changes he asked for, and what I did:

## 5. Acceptance tests (in his words)

**Status: DRAFT.** I drafted these from his answers above. Abdul Samad must
confirm or rewrite each one in his own words, then try it himself after the
demo. Mark passed or failed honestly.

| # | Test, in the client's words | Passed / failed | Notes |
|---|---|---|---|
| 1 | "When I ask for my stock, I see the balance of every item without counting it by hand." | | |
| 2 | "Items that are running low, like thread cones or labels, are clearly marked as low or out." | | |
| 3 | "I can see the history of one item: what came in, what went out, and when." | | |
| 4 | "My staff can request a purchase, but it is only placed when I approve it." | | |
| 5 | "After the weekly count, the stock balance matches what my store assistant counted, and wrong rows are listed so we can fix them." | | |
