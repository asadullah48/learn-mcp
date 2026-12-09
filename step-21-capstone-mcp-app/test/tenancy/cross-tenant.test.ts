import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { callTool, confirmedCall } from "../mcp-client";
import { asCompany, companyOf, connectAs, hasTestDb, insertFixture, onHand } from "../helpers";
import { bearer, connect, registerClient, signUp, type TestUser } from "../oauth-helper";

// Cross-tenant suite: two companies with the SAME SKUs and order numbers, each
// with a marker in a supplier's name. Every read from B must show only B's
// marker, every write from B must change only B, and the database itself
// (forced row-level security, connector role) must refuse to mix them even
// if the code forgot a filter.
const MARK_A = " [ALPHA-ONLY]";
const MARK_B = " [BRAVO-ONLY]";
const TABLES = ["company_settings", "suppliers", "products", "stock_movements", "purchase_orders", "purchase_order_lines", "stock_imports", "stock_import_rows"];

describe.skipIf(!hasTestDb)("cross-tenant isolation (with the test database)", () => {
  let a: TestUser, b: TestUser;
  let orgA = "", orgB = "";
  let tokenA = "", tokenB = "";

  beforeAll(async () => {
    const clientId = await registerClient();
    a = await signUp("AlphaOwner");
    b = await signUp("BravoOwner");
    orgA = await companyOf(a.userId);
    orgB = await companyOf(b.userId);
    await insertFixture(orgA, MARK_A);
    await insertFixture(orgB, MARK_B);
    tokenA = await connect(a, clientId);
    tokenB = await connect(b, clientId);
    // Each company gets an order (both become PO-0001) and a stock count import.
    vi.spyOn(env.STOCK_COUNTS, "sendBatch").mockResolvedValue(undefined as never);
    for (const [token, mark] of [[tokenA, MARK_A], [tokenB, MARK_B]] as const) {
      const po = await callTool("create_purchase_order", { supplier: `Karachi Packaging${mark}`, lines: [{ sku: "TAPE-48", quantity: 3 }], note: `note${mark}` }, bearer(token));
      expect(po.body.result.structuredContent.po_ref).toBe("PO-0001");
      await callTool("import_stock_count", { csv: "sku,counted_qty\nBOX-L,1" }, bearer(token));
      // A movement note with the marker, so the stock history can be checked too.
      await callTool("record_stock_movement", { sku: "LABEL-A6", reason: "receipt", quantity: 1, note: `delivery${mark}` }, bearer(token));
    }
    vi.restoreAllMocks();
  });

  it("every read tool from B shows B's data and never A's marker, ids or emails", async () => {
    for (const [tool, args] of [
      ["list_stock", {}],
      ["list_stock", { search: "tape" }],
      ["list_stock_movements", {}],
      ["list_stock_movements", { sku: "LABEL-A6" }],
      ["get_inventory_dashboard", {}],
      ["list_suppliers", {}],
      ["open_reorder_form", {}],
      ["get_purchase_order", { po_ref: "PO-0001" }],
      ["list_purchase_orders", {}],
      ["get_stock_count_status", {}],
      ["get_company_settings", {}],
      ["list_my_companies", {}],
      ["list_company_members", {}],
    ] as const) {
      const res = await callTool(tool, args, bearer(tokenB));
      const all = JSON.stringify(res.body);
      expect(res.body.result.isError, `${tool}: ${all.slice(0, 300)}`).toBeFalsy();
      expect(all, tool).not.toContain("ALPHA-ONLY");
      expect(all, tool).not.toContain(orgA);
      expect(all, tool).not.toContain(a.email);
    }
    // B's PO-0001 is B's own order.
    const po = await callTool("get_purchase_order", { po_ref: "PO-0001" }, bearer(tokenB));
    expect(po.body.result.structuredContent.supplier).toBe(`Karachi Packaging${MARK_B}`);
  });

  it("writes from B change only B, even with the same SKU, supplier name or order number", async () => {
    const beforeA = await onHand(orgA, "BOX-L");
    const sale = await callTool("record_stock_movement", { sku: "BOX-L", reason: "sale", quantity: 7 }, bearer(tokenB));
    expect(sale.body.result.isError).toBeFalsy();
    expect(await onHand(orgA, "BOX-L")).toBe(beforeA);
    // A's supplier name doesn't exist for B.
    const steal = await callTool("create_purchase_order", { supplier: `Karachi Packaging${MARK_A}`, lines: [{ sku: "TAPE-48", quantity: 1 }] }, bearer(tokenB));
    expect(steal.body.result.isError).toBe(true);
    expect(JSON.stringify(steal.body)).toContain("No supplier named");
    // Rejecting "PO-0001" as B rejects B's order, never A's.
    await confirmedCall("reject_purchase_order", { po_ref: "PO-0001" }, bearer(tokenB));
    const statusA = await asCompany(orgA, async (q) => (await q(`select status from purchase_orders where org_id = $1 and po_ref = 'PO-0001'`, [orgA])).rows[0].status);
    expect(statusA).toBe("pending_approval");
  });

  it("the database refuses on its own: the connector role sees only the company set in the transaction", async () => {
    const db = await connectAs("app");
    try {
      // No company set: every business table looks empty.
      for (const t of TABLES) {
        const { rows } = await db.query(`select count(*)::int as n from ${t}`);
        expect(rows[0].n, t).toBe(0);
      }
      await db.query("begin");
      await db.query("select set_config('app.tenant_id', $1, true)", [orgB]);
      for (const t of TABLES) {
        // Even a query that names A explicitly gets nothing back.
        const { rows } = await db.query(`select count(*)::int as n from ${t} where org_id = $1`, [orgA]);
        expect(rows[0].n, t).toBe(0);
      }
      // Writing a row for A while set to B is refused by WITH CHECK.
      await expect(db.query(`insert into suppliers (org_id, name) values ($1, 'Smuggled')`, [orgA])).rejects.toThrow(/row-level security/);
      await db.query("rollback");
      // The connector role can't skip the rules or empty a table.
      const { rows: role } = await db.query(`select rolbypassrls, rolsuper from pg_roles where rolname = current_user`);
      expect(role[0]).toEqual({ rolbypassrls: false, rolsuper: false });
      await expect(db.query(`truncate stock_movements`)).rejects.toThrow(/permission denied/);
      await expect(db.query(`delete from stock_movements`)).rejects.toThrow(/permission denied/);
    } finally {
      await db.end();
    }
  });
});
