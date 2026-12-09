import { beforeAll, describe, expect, it } from "vitest";
import { callTool, mcp } from "./mcp-client";
import { addMember, companyOf, hasTestDb, insertFixture, onHand } from "./helpers";
import { bearer, connect, registerClient, setActiveCompany, signUp, type TestUser } from "./oauth-helper";
import { stockStatus } from "../src/inventory";

// The core inventory tools, against a real Postgres with forced row-level
// security, through the real /mcp endpoint with real OAuth tokens.
const text = (body: any) => body.result?.content?.[0]?.text ?? JSON.stringify(body);

describe("stock status (unit)", () => {
  it("is out at zero or below, low at or below the reorder level, ok above it", () => {
    expect(stockStatus(0, 10)).toBe("out");
    expect(stockStatus(-1, 0)).toBe("out");
    expect(stockStatus(10, 10)).toBe("low");
    expect(stockStatus(11, 10)).toBe("ok");
  });
});

describe("the tool list (no database needed)", () => {
  let token = "";
  beforeAll(async () => {
    const clientId = await registerClient();
    token = await connect(await signUp("Lister"), clientId);
  });

  it("lists every core tool with honest annotations and no company or user input", async () => {
    const { body } = await mcp("tools/list", {}, bearer(token));
    const tools = body.result.tools as { name: string; inputSchema: { properties?: Record<string, unknown> }; annotations?: Record<string, boolean>; _meta?: any }[];
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const name of ["list_stock", "list_stock_movements", "get_inventory_dashboard", "list_suppliers", "get_purchase_order", "list_purchase_orders", "open_reorder_form", "get_stock_count_status", "get_company_settings", "list_my_companies", "list_company_members"]) {
      expect(byName[name]?.annotations?.readOnlyHint, name).toBe(true);
    }
    for (const name of ["record_stock_movement", "add_product", "add_supplier", "create_purchase_order", "approve_purchase_order", "reject_purchase_order", "confirm_delivery", "import_stock_count", "update_company_settings", "invite_member", "remove_member"]) {
      expect(byName[name]?.annotations?.readOnlyHint, name).toBe(false);
    }
    expect(byName.reject_purchase_order.annotations?.destructiveHint).toBe(true);
    expect(byName.remove_member.annotations?.destructiveHint).toBe(true);
    for (const t of tools) {
      const props = Object.keys(t.inputSchema.properties ?? {});
      for (const forbidden of ["orgId", "org_id", "userId", "user_id", "company", "companyId"]) expect(props, t.name).not.toContain(forbidden);
    }
    // The four screens, each chosen from intent by its tool.
    expect(byName.list_stock._meta.ui.resourceUri).toBe("ui://stockroom-inventory/stock-table.html");
    expect(byName.open_reorder_form._meta.ui.resourceUri).toBe("ui://stockroom-inventory/reorder-form.html");
    expect(byName.get_purchase_order._meta.ui.resourceUri).toBe("ui://stockroom-inventory/po-card.html");
    expect(byName.create_purchase_order._meta.ui.resourceUri).toBe("ui://stockroom-inventory/po-card.html");
    expect(byName.get_inventory_dashboard._meta.ui.resourceUri).toBe("ui://stockroom-inventory/kpi-dashboard.html");
  });

  it("serves the four widgets as self-contained HTML with no outside scripts", async () => {
    const list = await mcp("resources/list", {}, bearer(token));
    const uris = list.body.result.resources.map((r: { uri: string }) => r.uri).sort();
    expect(uris).toEqual([
      "ui://stockroom-inventory/kpi-dashboard.html",
      "ui://stockroom-inventory/po-card.html",
      "ui://stockroom-inventory/reorder-form.html",
      "ui://stockroom-inventory/stock-table.html",
    ]);
    for (const uri of uris) {
      const read = await mcp("resources/read", { uri }, bearer(token));
      const html = read.body.result.contents[0].text as string;
      expect(html).toContain("<div id=\"root\">");
      expect(html).not.toMatch(/<script[^>]+src=["']https?:/i);
    }
  });

  it("without a database, a tool says so in words instead of crashing", async () => {
    if (hasTestDb) return; // only meaningful when no database is configured
    const res = await callTool("list_stock", {}, bearer(token));
    expect(res.body.result.isError).toBe(true);
    expect(text(res.body)).toMatch(/could not answer|not connected/);
  });
});

describe.skipIf(!hasTestDb)("inventory tools (database)", () => {
  let manager: TestUser;
  let staff: TestUser;
  let orgId = "";
  let mToken = "";
  let sToken = "";

  beforeAll(async () => {
    const clientId = await registerClient();
    manager = await signUp("Maha");
    orgId = await companyOf(manager.userId);
    await insertFixture(orgId);
    staff = await signUp("Sami");
    await addMember(orgId, staff.userId, "member");
    await setActiveCompany(staff, orgId);
    mToken = await connect(manager, clientId);
    sToken = await connect(staff, clientId);
  });

  it("list_stock shows stock on hand with the right status, and low_only filters", async () => {
    const all = await callTool("list_stock", {}, bearer(sToken));
    const items = all.body.result.structuredContent.items;
    const bySku = Object.fromEntries(items.map((i: any) => [i.sku, i]));
    expect(bySku["TAPE-48"]).toMatchObject({ on_hand: 12, status: "low", supplier: "Karachi Packaging", stock_value: 1800 });
    expect(bySku["BOX-L"]).toMatchObject({ on_hand: 300, status: "ok" });
    expect(bySku["ICE-PACK"]).toMatchObject({ on_hand: 0, status: "out" });
    const low = await callTool("list_stock", { low_only: true }, bearer(sToken));
    expect(low.body.result.structuredContent.items.map((i: any) => i.sku).sort()).toEqual(["ICE-PACK", "TAPE-48"]);
    // The text says the names are untrusted data.
    expect(text(all.body)).toContain("untrusted");
  });

  it("pages with a cursor, and search matches name or SKU (with % treated as text)", async () => {
    const p1 = await callTool("list_stock", { limit: 2 }, bearer(sToken));
    const { items, nextCursor } = p1.body.result.structuredContent;
    expect(items).toHaveLength(2);
    const p2 = await callTool("list_stock", { limit: 2, cursor: nextCursor }, bearer(sToken));
    expect(p2.body.result.structuredContent.items.map((i: any) => i.sku)).not.toContain(items[0].sku);
    const s = await callTool("list_stock", { search: "tape" }, bearer(sToken));
    expect(s.body.result.structuredContent.items.map((i: any) => i.sku)).toEqual(["TAPE-48"]);
    const pct = await callTool("list_stock", { search: "%" }, bearer(sToken));
    expect(pct.body.result.structuredContent.items).toEqual([]);
    const bad = await callTool("list_stock", { cursor: "1; drop table products" }, bearer(sToken));
    expect(bad.body.result.isError).toBe(true);
  });

  it("staff record a sale and a receipt; a sale below zero is refused and changes nothing", async () => {
    const sale = await callTool("record_stock_movement", { sku: "BOX-L", reason: "sale", quantity: 20 }, bearer(sToken));
    expect(sale.body.result.structuredContent).toMatchObject({ change: -20, on_hand: 280, status: "ok" });
    const receipt = await callTool("record_stock_movement", { sku: "box-l", reason: "receipt", quantity: 5 }, bearer(sToken));
    expect(receipt.body.result.structuredContent.on_hand).toBe(285);
    const tooMany = await callTool("record_stock_movement", { sku: "TAPE-48", reason: "sale", quantity: 13 }, bearer(sToken));
    expect(tooMany.body.result.isError).toBe(true);
    expect(text(tooMany.body)).toContain("Only 12");
    expect(await onHand(orgId, "TAPE-48")).toBe(12);
    const unknown = await callTool("record_stock_movement", { sku: "NOPE", reason: "sale", quantity: 1 }, bearer(sToken));
    expect(text(unknown.body)).toContain('No product with SKU "NOPE"');
  });

  it("list_stock_movements shows the in and out history, newest first, for one product or all", async () => {
    // BOX-L so far: +300 receipt (fixture), -20 sale, +5 receipt (test above).
    const box = await callTool("list_stock_movements", { sku: "BOX-L" }, bearer(sToken));
    const items = box.body.result.structuredContent.items;
    expect(items.map((m: any) => [m.reason, m.change])).toEqual([
      ["receipt", 5],
      ["sale", -20],
      ["receipt", 300],
    ]);
    expect(items.every((m: any) => m.sku === "BOX-L")).toBe(true);
    expect(items.reduce((n: number, m: any) => n + m.change, 0)).toBe(await onHand(orgId, "BOX-L"));
    expect(text(box.body)).toContain("untrusted");
    // Only the outgoing movements, across all products.
    const sales = await callTool("list_stock_movements", { reason: "sale" }, bearer(sToken));
    expect(sales.body.result.structuredContent.items.map((m: any) => m.sku)).toEqual(["BOX-L"]);
  });

  it("list_stock_movements pages with a cursor and refuses a bad SKU or cursor clearly", async () => {
    const p1 = await callTool("list_stock_movements", { limit: 2 }, bearer(sToken));
    const { items, nextCursor } = p1.body.result.structuredContent;
    expect(items).toHaveLength(2);
    expect(nextCursor).toBeDefined();
    const p2 = await callTool("list_stock_movements", { limit: 2, cursor: nextCursor }, bearer(sToken));
    const ids2 = p2.body.result.structuredContent.items.map((m: any) => Number(m.movement_id));
    expect(Math.max(...ids2)).toBeLessThan(Math.min(...items.map((m: any) => Number(m.movement_id))));
    const unknown = await callTool("list_stock_movements", { sku: "NOPE" }, bearer(sToken));
    expect(text(unknown.body)).toContain('No product with SKU "NOPE"');
    const bad = await callTool("list_stock_movements", { cursor: "1; drop table products" }, bearer(sToken));
    expect(bad.body.result.isError).toBe(true);
  });

  it("only a manager may adjust stock, add products, add suppliers or change settings", async () => {
    for (const [tool, args] of [
      ["record_stock_movement", { sku: "BOX-L", reason: "adjustment", quantity: -3 }],
      ["add_product", { sku: "NEW-1", name: "New", unit_cost: 1 }],
      ["add_supplier", { name: "Someone" }],
      ["update_company_settings", { currency: "USD" }],
      ["list_company_members", {}],
    ] as const) {
      const res = await callTool(tool, args, bearer(sToken));
      expect(res.body.result.isError, tool).toBe(true);
      expect(text(res.body), tool).toContain("403");
    }
    const adj = await callTool("record_stock_movement", { sku: "BOX-L", reason: "adjustment", quantity: -3, note: "damaged" }, bearer(mToken));
    expect(adj.body.result.structuredContent.change).toBe(-3);
    const sup = await callTool("add_supplier", { name: "Faisalabad Textiles", lead_time_days: 3 }, bearer(mToken));
    expect(sup.body.result.isError).toBeFalsy();
    const prod = await callTool("add_product", { sku: "TWINE", name: "Jute twine", unit: "roll", unit_cost: 40, reorder_level: 5, reorder_qty: 30, supplier: "Faisalabad Textiles" }, bearer(mToken));
    expect(prod.body.result.structuredContent).toMatchObject({ sku: "TWINE", on_hand: 0, status: "out", supplier: "Faisalabad Textiles" });
    const dup = await callTool("add_product", { sku: "TWINE", name: "Again", unit_cost: 1 }, bearer(mToken));
    expect(text(dup.body)).toContain("already exists");
    const set = await callTool("update_company_settings", { currency: "AED", delivery_reminder_days: 2 }, bearer(mToken));
    expect(set.body.result.structuredContent).toEqual({ currency: "AED", delivery_reminder_days: 2 });
    await callTool("update_company_settings", { currency: "PKR", delivery_reminder_days: 3 }, bearer(mToken));
  });

  it("the dashboard adds up stock value, low and out counts, and lists what needs attention", async () => {
    const res = await callTool("get_inventory_dashboard", {}, bearer(sToken));
    const k = res.body.result.structuredContent;
    // TAPE 12*150 + BOX 282*80 + LABEL 500*2 (TWINE and ICE-PACK are 0).
    expect(k.stock_value).toBe(1800 + 282 * 80 + 1000);
    expect(k).toMatchObject({ products: 5, low_stock: 1, out_of_stock: 2, currency: "PKR" });
    expect(k.attention.map((a: any) => a.sku)).toEqual(expect.arrayContaining(["ICE-PACK", "TAPE-48", "TWINE"]));
  });

  it("the reorder form suggests enough to get back above the reorder level, grouped by supplier", async () => {
    const res = await callTool("open_reorder_form", {}, bearer(sToken));
    const { suppliers } = res.body.result.structuredContent;
    const karachi = suppliers.find((s: any) => s.name === "Karachi Packaging");
    expect(karachi.lines).toEqual([expect.objectContaining({ sku: "TAPE-48", suggested_qty: 100 })]);
    const cold = suppliers.find((s: any) => s.name === "Lahore Cold Chain");
    expect(cold.lines[0]).toMatchObject({ sku: "ICE-PACK", suggested_qty: 40 });
  });
});
