import { beforeAll, describe, expect, it } from "vitest";
import { callTool, mcp, useDefaultHeaders } from "./mcp-client";
import { companyOf, hasTestDb, insertFixture } from "./helpers";
import { bearer, connect, registerClient, signUp } from "./oauth-helper";

// Every test here runs as "Tester", admin of their own new company.
let testerOrg = "";
beforeAll(async () => {
  const user = await signUp("Tester");
  testerOrg = await companyOf(user.userId);
  useDefaultHeaders(bearer(await connect(user, await registerClient())));
});

const isError = (body: any) => Boolean(body.result?.isError ?? body.error);

describe("step 08 sales tools (no database needed)", () => {
  it("lists the sales, orders, company (step 7) and search (step 8) tools", async () => {
    const { body } = await mcp("tools/list");
    const names = body.result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "clear_draft",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "generate_sales_report",
      "get_company_playbook",
      "get_company_settings",
      "get_import_status",
      "get_my_plan",
      "get_report_status",
      "get_sales_kpis",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "list_recent_events",
      "open_order_form",
      "remove_member",
      "search_sales_policy",
      "start_sales_report",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "upgrade_plan",
      "view_draft",
    ]);
  });

  it("annotates every tool: reads are read-only; only remove_member and clear_draft are destructive", async () => {
    const { body } = await mcp("tools/list");
    const writes: Record<string, { destructiveHint: boolean; idempotentHint: boolean }> = {
      create_order: { destructiveHint: false, idempotentHint: false },
      update_company_settings: { destructiveHint: false, idempotentHint: true },
      invite_member: { destructiveHint: false, idempotentHint: false },
      remove_member: { destructiveHint: true, idempotentHint: true },
      add_policy_document: { destructiveHint: false, idempotentHint: false },
      update_company_playbook: { destructiveHint: false, idempotentHint: true },
      add_to_draft: { destructiveHint: false, idempotentHint: false },
      clear_draft: { destructiveHint: true, idempotentHint: true },
      submit_draft: { destructiveHint: false, idempotentHint: false },
      bulk_import_orders: { destructiveHint: false, idempotentHint: false },
      start_sales_report: { destructiveHint: false, idempotentHint: false },
      approve_report: { destructiveHint: false, idempotentHint: true },
      generate_sales_report: { destructiveHint: false, idempotentHint: false },
      upgrade_plan: { destructiveHint: false, idempotentHint: false },
    };
    for (const tool of body.result.tools) {
      const write = writes[tool.name];
      expect(tool.annotations.readOnlyHint, tool.name).toBe(!write);
      if (write) {
        expect(tool.annotations.destructiveHint, tool.name).toBe(write.destructiveHint);
        expect(tool.annotations.idempotentHint, tool.name).toBe(write.idempotentHint);
      }
    }
  });

  it("no tool accepts a company or user id as input", async () => {
    const { body } = await mcp("tools/list");
    for (const tool of body.result.tools) {
      const fields = Object.keys(tool.inputSchema.properties ?? {});
      for (const f of fields) expect(f, `${tool.name}.${f}`).not.toMatch(/org|company|tenant|user_?id|member_?id/i);
    }
  });

  it("validates create_order input before touching the database", async () => {
    const bad = [
      { customer: "   ", items: [{ product: "Tape", quantity: 1 }] },
      { customer: "Ali Store", items: [] },
      { customer: "Ali Store", items: [{ product: "Tape", quantity: 0 }] },
      { customer: "Ali Store", items: [{ product: "Tape", quantity: 1 }, { product: "Tape", quantity: 2 }] },
    ];
    for (const args of bad) expect(isError((await callTool("create_order", args)).body)).toBe(true);
  });

  it("rejects a forged list_orders cursor with a clear message", async () => {
    const { body } = await callTool("list_orders", { cursor: "bm90LWEtY3Vyc29y" });
    expect(body.result.isError).toBe(true);
  });

  it("offers exactly ten named questions and no way to send SQL", async () => {
    const { body } = await mcp("tools/list");
    const tool = body.result.tools.find((t: any) => t.name === "answer_business_question");
    expect(tool.inputSchema.properties.question.enum).toHaveLength(10);
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(["from", "limit", "question", "to"]);
  });

  it("rejects an unknown question, a bad date and a limit over 20", async () => {
    expect(isError((await callTool("answer_business_question", { question: "drop_tables" })).body)).toBe(true);
    expect(isError((await callTool("answer_business_question", { question: "monthly_revenue", from: "01/02/2026" })).body)).toBe(true);
    expect(isError((await callTool("answer_business_question", { question: "top_products", limit: 500 })).body)).toBe(true);
  });

  it("rejects a date range that ends before it starts", async () => {
    const { body } = await callTool("answer_business_question", { question: "monthly_revenue", from: "2026-03-01", to: "2026-01-01" });
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("from");
  });

  it.skipIf(hasTestDb)("explains clearly when the database is not connected", async () => {
    const { body } = await callTool("describe_schema");
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("could not answer");
  });
});

describe.skipIf(!hasTestDb)("step 08 sales tools (with the test database)", () => {
  beforeAll(async () => {
    await insertFixture(testerOrg);
  });

  const ask = async (question: string, extra: Record<string, unknown> = {}) =>
    (await callTool("answer_business_question", { question, ...extra })).body.result.structuredContent.rows;

  it("describes the five tables with the company in every primary key", async () => {
    const { body } = await callTool("describe_schema");
    const tables = body.result.structuredContent.tables;
    expect(tables.map((t: any) => t.table)).toEqual(["customers", "categories", "products", "orders", "order_items"]);
    for (const t of tables) {
      const pk = t.constraints.find((c: any) => c.kind === "primary key");
      expect(pk.definition).toMatch(/^PRIMARY KEY \(org_id,/);
      // Only the four readable kinds, never Postgres 18's raw NOT NULL entries ("n").
      for (const c of t.constraints) {
        expect(["primary key", "foreign key", "unique", "check"]).toContain(c.kind);
      }
    }
  });

  it("answers totals exactly", async () => {
    expect(await ask("average_order_value")).toEqual([{ orders: 3, revenue: 28800, average_order_value: 9600 }]);
    expect(await ask("monthly_revenue")).toEqual([
      { month: "2026-01", orders: 1, revenue: 18800 },
      { month: "2026-02", orders: 2, revenue: 10000 },
    ]);
  });

  it("ranks products and customers", async () => {
    expect(await ask("top_products")).toEqual([
      { product: "Cold Box", category: "Cold chain", units: 3, revenue: 26000 },
      { product: "Tape", category: "Packaging", units: 15, revenue: 2800 },
    ]);
    expect((await ask("best_customers", { limit: 1 }))[0]).toEqual({ customer: "Ali Store", city: "Lahore", orders: 2, revenue: 19800 });
    expect(await ask("repeat_customers")).toEqual([{ customer: "Ali Store", orders: 2, first_order: "2026-01-10", last_order: "2026-02-20" }]);
  });

  it("keeps the sale price (the copy on purpose) separate from today's list price", async () => {
    expect(await ask("price_changes")).toEqual([
      { product: "Cold Box", current_list_price: 9000, lowest_sold_at: 8500, highest_sold_at: 9000 },
      { product: "Tape", current_list_price: 200, lowest_sold_at: 180, highest_sold_at: 200 },
    ]);
  });

  it("filters by date range", async () => {
    expect(await ask("average_order_value", { from: "2026-02-01", to: "2026-02-28" })).toEqual([
      { orders: 2, revenue: 10000, average_order_value: 5000 },
    ]);
  });

  it("shows the spreadsheet's anomalies next to the normalized answer", async () => {
    const { body } = await callTool("compare_designs", { comparison: "customer_count" });
    const r = body.result.structuredContent;
    expect(r.flat).toEqual([{ distinct_emails: 2, distinct_name_city_pairs: 3 }]);
    expect(r.normalized).toEqual([{ customers: 2 }]);
    expect(r.anomalies.join(" ")).toContain("Ali Store has 2 cities");
    expect(r.anomalies.join(" ")).toContain("1NF");
  });


  it("pages through orders with a cursor, newest first", async () => {
    const first = (await callTool("list_orders", { limit: 2 })).body.result.structuredContent;
    expect(first.orders.map((o: any) => o.order_ref)).toEqual(["SO-3", "SO-2"]);
    expect(first.nextCursor).toBeTruthy();
    // The model may only read the text, so the text must carry the cursor too.
    const firstText = (await callTool("list_orders", { limit: 2 })).body.result.content[0].text;
    expect(firstText).toContain(first.nextCursor);
    const second = (await callTool("list_orders", { limit: 2, cursor: first.nextCursor })).body.result.structuredContent;
    expect(second.orders.map((o: any) => o.order_ref)).toEqual(["SO-1"]);
    expect(second.orders[0].total).toBe(18800);
    expect(second.nextCursor).toBeUndefined();
  });

  it("filters orders by customer and product, treating % literally", async () => {
    const byCustomer = (await callTool("list_orders", { customer: "bilal" })).body.result.structuredContent;
    expect(byCustomer.orders.map((o: any) => o.order_ref)).toEqual(["SO-2"]);
    const byProduct = (await callTool("list_orders", { product: "Cold" })).body.result.structuredContent;
    expect(byProduct.orders.map((o: any) => o.order_ref)).toEqual(["SO-2", "SO-1"]);
    const wildcard = (await callTool("list_orders", { customer: "%" })).body.result.structuredContent;
    expect(wildcard.orders).toEqual([]);
  });

  it("summarises sales by customer", async () => {
    const { body } = await callTool("get_sales_summary", { group_by: "customer" });
    expect(body.result.structuredContent.rows).toEqual([
      { customer: "Ali Store", city: "Lahore", orders: 2, revenue: 19800 },
      { customer: "Bilal Mart", city: "Karachi", orders: 1, revenue: 9000 },
    ]);
  });

  it("creates an order in one transaction at today's list price", async () => {
    const { body } = await callTool("create_order", {
      customer: "bilal mart",
      order_date: "2026-03-01",
      items: [{ product: "Cold Box", quantity: 1 }, { product: "Tape", quantity: 4 }],
    });
    const order = body.result.structuredContent;
    expect(order.lines).toEqual([
      { product: "Cold Box", quantity: 1, unit_price: 9000, amount: 9000 },
      { product: "Tape", quantity: 4, unit_price: 200, amount: 800 },
    ]);
    expect(order.total).toBe(9800);
    const listed = (await callTool("list_orders", { from: "2026-03-01" })).body.result.structuredContent;
    expect(listed.orders.map((o: any) => o.order_ref)).toEqual([order.order_ref]);
  });

  it("finds the customer by name and city, and explains a wrong city clearly", async () => {
    const wrongCity = await callTool("create_order", { customer: "Ali Store", city: "Quetta", items: [{ product: "Tape", quantity: 1 }] });
    expect(wrongCity.body.result.isError).toBe(true);
    expect(wrongCity.body.result.content[0].text).toContain('No customer named "Ali Store" in Quetta');
  });

  it("saves nothing when one product is unknown (rollback)", async () => {
    const before = (await callTool("list_orders", { limit: 50 })).body.result.structuredContent.orders.length;
    const { body } = await callTool("create_order", {
      customer: "Ali Store",
      items: [{ product: "Cold Box", quantity: 1 }, { product: "No Such Thing", quantity: 1 }],
    });
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("No Such Thing");
    const after = (await callTool("list_orders", { limit: 50 })).body.result.structuredContent.orders.length;
    expect(after).toBe(before);
  });

  it("another company sees none of this company's sales", async () => {
    const other = await signUp("Other");
    const token = await connect(other, await registerClient());
    const { body } = await callTool("answer_business_question", { question: "average_order_value" }, bearer(token));
    expect(body.result.structuredContent.rows).toEqual([{ orders: 0, revenue: 0, average_order_value: 0 }]);
    const cmp = await callTool("compare_designs", { comparison: "customer_count" }, bearer(token));
    expect(cmp.body.result.structuredContent.normalized).toEqual([{ customers: 0 }]);
  });
});
