import { beforeAll, describe, expect, it } from "vitest";
import { bearer, connect, registerClient, signUp } from "./oauth-helper";
import { callTool, mcp } from "./mcp-client";
import { companyOf, hasTestDb, insertFixture } from "./helpers";

let orgA = "";
let orgB = "";
let tokenA = "";
let tokenB = "";

beforeAll(async () => {
  const [userA, userB] = await Promise.all([signUp("DashAlice"), signUp("DashBob")]);
  [orgA, orgB] = await Promise.all([companyOf(userA.userId), companyOf(userB.userId)]);
  const [clientA, clientB] = await Promise.all([registerClient(), registerClient()]);
  [tokenA, tokenB] = await Promise.all([connect(userA, clientA), connect(userB, clientB)]);
  if (hasTestDb) {
    await insertFixture(orgA);
  }
});

describe("step 19 generative UI dashboard (no database needed)", () => {
  it("exposes get_sales_kpis linked to kpi-card widget and sales-dashboard skill privately", async () => {
    const toolsRes = await mcp("tools/list", {}, bearer(tokenA));
    const kpiTool = (toolsRes.body.result.tools as Array<{ name: string; _meta?: { ui?: { resourceUri?: string } }; annotations?: { readOnlyHint?: boolean } }>).find(
      (t) => t.name === "get_sales_kpis",
    );
    expect(kpiTool).toBeTruthy();
    expect(kpiTool?.annotations?.readOnlyHint).toBe(true);
    expect(kpiTool?._meta?.ui?.resourceUri).toBe("ui://stockroom/kpi-card.html");

    const skillsRes = await mcp("skills/list", {}, bearer(tokenA));
    expect(skillsRes.body.result.cacheScope).toBe("private");
    const uris = (skillsRes.body.result.skills as Array<{ uri: string }>).map((s) => s.uri);
    expect(uris).toContain("skill://stockroom/sales-dashboard/SKILL.md");
  });

  it("refuses inverted date range on get_sales_kpis cleanly", async () => {
    const res = await callTool("get_sales_kpis", { from: "2026-05-01", to: "2026-04-01" }, bearer(tokenA));
    expect(res.body.result.isError).toBe(true);
  });
});

describe.skipIf(!hasTestDb)("step 19 generative UI dashboard (with test database)", () => {
  it("computes accurate KPIs, prior-period delta, target attainment, and isolates tenants", async () => {
    await callTool("update_company_playbook", { monthly_revenue_target: 14400 }, bearer(tokenA));

    const all = await callTool("get_sales_kpis", {}, bearer(tokenA));
    expect(all.body.result.isError).toBeFalsy();
    expect(all.body.result.structuredContent).toMatchObject({
      revenue: 28800,
      orders: 3,
      average_order_value: 9600,
      active_customers: 2,
      monthly_target: 14400,
      target_attainment_pct: 200,
      top_customer: { name: "Ali Store", revenue: 19800 },
      top_product: { name: "Cold Box", units: 3 },
    });

    // Feb 2026 (10,000) vs prior 28 days in Jan 2026 (SO-1 = 18,800) -> change = -46.8%
    const feb = await callTool("get_sales_kpis", { from: "2026-02-01", to: "2026-02-28" }, bearer(tokenA));
    expect(feb.body.result.isError).toBeFalsy();
    expect(feb.body.result.structuredContent).toMatchObject({
      revenue: 10000,
      orders: 2,
      previous_revenue: 18800,
      revenue_change_pct: -46.8,
    });

    // Tenant B has zero orders seeded and sees zero from A.
    const emptyB = await callTool("get_sales_kpis", {}, bearer(tokenB));
    expect(emptyB.body.result.isError).toBeFalsy();
    expect(emptyB.body.result.structuredContent).toMatchObject({
      revenue: 0,
      orders: 0,
      active_customers: 0,
      monthly_target: null,
      top_customer: null,
      top_product: null,
    });
  });
});
