import { beforeAll, describe, expect, it } from "vitest";
import { callTool, mcp, useDefaultHeaders } from "./mcp-client";
import { companyOf, hasTestDb, insertFixture } from "./helpers";
import { bearer, connect, registerClient, signUp } from "./oauth-helper";

// Step 9: MCP Apps widgets. These check the standard wiring that both Claude
// and ChatGPT rely on: ui:// resources with the MCP Apps MIME type, tools that
// point at them, and self-contained HTML that the host's sandbox can load.
const MIME = "text/html;profile=mcp-app";
const LINKS: Record<string, string> = {
  get_sales_kpis: "ui://stockroom/kpi-card.html", // step 19: KPI scorecard
  list_orders: "ui://stockroom/orders-table.html",
  get_sales_summary: "ui://stockroom/sales-chart.html",
  open_order_form: "ui://stockroom/order-form.html",
  get_report_status: "ui://stockroom/task-status.html", // step 14: TaskStatus
  get_my_plan: "ui://stockroom/my-plan.html", // step 20: plan and usage
};

let testerOrg = "";
beforeAll(async () => {
  const user = await signUp("WidgetTester");
  testerOrg = await companyOf(user.userId);
  useDefaultHeaders(bearer(await connect(user, await registerClient())));
});

describe("step 09 widgets (no database needed)", () => {
  it("lists the four widgets as ui:// resources with the MCP Apps MIME type", async () => {
    const { body } = await mcp("resources/list");
    const ui = body.result.resources.filter((r: { uri: string }) => r.uri.startsWith("ui://"));
    expect(ui.map((r: { uri: string }) => r.uri).sort()).toEqual(Object.values(LINKS).sort());
    for (const r of ui) expect(r.mimeType, r.uri).toBe(MIME);
  });

  it("points list_orders, get_sales_summary, open_order_form and get_report_status at their widgets, and no other tool", async () => {
    const { body } = await mcp("tools/list");
    for (const tool of body.result.tools) {
      const uri = tool._meta?.ui?.resourceUri;
      expect(uri, tool.name).toBe(LINKS[tool.name]);
    }
  });

  it.each(Object.values(LINKS))("serves %s as one self-contained HTML file", async (uri) => {
    const { body } = await mcp("resources/read", { uri });
    const [content] = body.result.contents;
    expect(content.uri).toBe(uri);
    expect(content.mimeType).toBe(MIME);
    expect(content.text).toMatch(/^<!doctype html>/i);
    expect(content.text).toContain('<div id="root"></div>');
    // Nothing loaded from another site: the host's sandbox would block it.
    expect(content.text).not.toMatch(/<script[^>]+src=["']https?:/i);
    expect(content.text).not.toMatch(/<link[^>]+href=["']https?:/i);
    // Static HTML: no company data is baked into a widget.
    expect(content.text).not.toContain(testerOrg);
  });

  it("open_order_form is read-only and keeps a text answer for chat apps without widgets", async () => {
    const { body } = await mcp("tools/list");
    const tool = body.result.tools.find((t: { name: string }) => t.name === "open_order_form");
    expect(tool.annotations.readOnlyHint).toBe(true);
    expect(tool.inputSchema.properties ?? {}).toEqual({});
  });

  it("without a database, a widget tool still answers with a clear text error", async () => {
    if (hasTestDb) return; // covered by the database tests below
    const res = await callTool("open_order_form");
    expect(res.body.result.isError).toBe(true);
    expect(res.body.result.content[0].text).toMatch(/database/i);
  });
});

describe.skipIf(!hasTestDb)("step 09 widgets (with the test database)", () => {
  beforeAll(async () => {
    await insertFixture(testerOrg);
  });

  it("open_order_form returns the company's customers and products with prices", async () => {
    const res = await callTool("open_order_form");
    expect(res.body.result.isError).toBeFalsy();
    const { customers, products, truncated } = res.body.result.structuredContent;
    expect(customers).toEqual([
      { name: "Ali Store", city: "Lahore" },
      { name: "Bilal Mart", city: "Karachi" },
    ]);
    expect(products.map((p: { name: string }) => p.name).sort()).toEqual(["Cold Box", "Tape"]);
    for (const p of products) expect(typeof p.list_price).toBe("number");
    expect(truncated).toBe(false);
    expect(res.body.result.content[0].text).toContain("2 customers and 2 products");
  });

  it("the form's call to create_order (what the widget sends) saves and prices the order on the server", async () => {
    const res = await callTool("create_order", {
      customer: "Ali Store",
      city: "Lahore",
      items: [{ product: "Tape", quantity: 3 }],
    });
    expect(res.body.result.isError).toBeFalsy();
    const order = res.body.result.structuredContent;
    expect(order.customer).toBe("Ali Store");
    expect(order.lines).toHaveLength(1);
    expect(order.total).toBe(order.lines[0].unit_price * 3);
  });

  it("the table's Load more call (list_orders with a cursor) returns the next page", async () => {
    const first = await callTool("list_orders", { limit: 2 });
    const page1 = first.body.result.structuredContent;
    expect(page1.orders).toHaveLength(2);
    expect(page1.nextCursor).toBeTruthy();
    const second = await callTool("list_orders", { limit: 2, cursor: page1.nextCursor });
    const page2 = second.body.result.structuredContent;
    const ids = new Set(page1.orders.map((o: { order_id: number }) => o.order_id));
    for (const o of page2.orders) expect(ids.has(o.order_id)).toBe(false);
  });

  it("get_sales_summary rows carry the label and revenue the chart draws", async () => {
    const res = await callTool("get_sales_summary", { group_by: "month" });
    const { group_by, rows } = res.body.result.structuredContent;
    expect(group_by).toBe("month");
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(typeof r.month).toBe("string");
      expect(typeof r.revenue).toBe("number");
    }
  });
});
