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

describe("step 05 sales tools (no database needed)", () => {
  it("lists the three sales tools plus the admin tool, and no notes tools", async () => {
    const { body } = await mcp("tools/list");
    const names = body.result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual(["answer_business_question", "compare_designs", "describe_schema", "list_company_members"]);
  });

  it("marks every tool read-only", async () => {
    const { body } = await mcp("tools/list");
    for (const tool of body.result.tools) expect(tool.annotations.readOnlyHint).toBe(true);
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
    expect(body.result.content[0].text).toContain("DATABASE_URL");
  });
});

describe.skipIf(!hasTestDb)("step 05 sales tools (with the test database)", () => {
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

  it("another company sees none of this company's sales", async () => {
    const other = await signUp("Other");
    const token = await connect(other, await registerClient());
    const { body } = await callTool("answer_business_question", { question: "average_order_value" }, bearer(token));
    expect(body.result.structuredContent.rows).toEqual([{ orders: 0, revenue: 0, average_order_value: 0 }]);
    const cmp = await callTool("compare_designs", { comparison: "customer_count" }, bearer(token));
    expect(cmp.body.result.structuredContent.normalized).toEqual([{ customers: 0 }]);
  });
});
