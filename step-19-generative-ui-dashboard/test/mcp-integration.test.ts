import { beforeAll, describe, expect, it } from "vitest";
import { bearer, connect, registerClient, signUp } from "./oauth-helper";
import { callTool, mcp } from "./mcp-client";
import { companyOf, hasTestDb, insertFixture } from "./helpers";

let orgA = "";
let orgB = "";
let tokenA = "";
let tokenB = "";

beforeAll(async () => {
  const [userA, userB] = await Promise.all([signUp("IntAlice"), signUp("IntBob")]);
  [orgA, orgB] = await Promise.all([companyOf(userA.userId), companyOf(userB.userId)]);
  const [clientA, clientB] = await Promise.all([registerClient(), registerClient()]);
  [tokenA, tokenB] = await Promise.all([connect(userA, clientA), connect(userB, clientB)]);
  if (hasTestDb) {
    await insertFixture(orgA);
    await insertFixture(orgB);
  }
});

describe("step 17 MCP integration: surface contract and tenant isolation", () => {
  it("lists all 30 tools with non-empty descriptions and without tenant id inputs", async () => {
    const { status, body } = await mcp("tools/list", {}, bearer(tokenA));
    expect(status).toBe(200);
    const tools = body.result.tools as Array<{ name: string; description?: string; inputSchema?: { properties?: Record<string, unknown> } }>;
    expect(tools.length).toBe(30);
    for (const tool of tools) {
      expect(tool.description?.trim().length ?? 0, tool.name).toBeGreaterThan(20);
      const props = Object.keys(tool.inputSchema?.properties ?? {});
      expect(props, tool.name).not.toContain("orgId");
      expect(props, tool.name).not.toContain("userId");
      expect(props, tool.name).not.toContain("org_id");
      expect(props, tool.name).not.toContain("user_id");
    }
  });

  it("exposes UI widgets and skill resources cleanly per tenant", async () => {
    const res = await mcp("resources/list", {}, bearer(tokenA));
    expect(res.status).toBe(200);
    const uris = (res.body.result.resources as Array<{ uri: string }>).map((r) => r.uri);
    expect(uris).toContain("ui://stockroom/orders-table.html");
    expect(uris).toContain("ui://stockroom/sales-chart.html");
    expect(uris).toContain("ui://stockroom/order-form.html");
    expect(uris).toContain("ui://stockroom/task-status.html");
  });

  it("isolates draft orders and company memberships between Alice and Bob over MCP", async () => {
    const addA = await callTool("add_to_draft", { product: "Cold Box", quantity: 3 }, bearer(tokenA));
    expect(addA.body.result.isError).toBeFalsy();

    const viewB = await callTool("view_draft", {}, bearer(tokenB));
    expect(viewB.body.result.isError).toBeFalsy();
    expect(viewB.body.result.structuredContent.draft).toBeNull();

    const membersA = await callTool("list_company_members", {}, bearer(tokenA));
    const membersB = await callTool("list_company_members", {}, bearer(tokenB));
    expect(membersA.body.result.structuredContent.members.map((m: { email: string }) => m.email)).not.toEqual(
      membersB.body.result.structuredContent.members.map((m: { email: string }) => m.email),
    );
  });

  it.skipIf(!hasTestDb)("isolates created orders and event cursors across companies over MCP", async () => {
    const createdA = await callTool(
      "create_order",
      {
        customer: "Ali Store",
        order_date: "2026-12-07",
        items: [{ product: "Cold Box", quantity: 2 }],
      },
      bearer(tokenA),
    );
    expect(createdA.body.result.isError).toBeFalsy();
    const orderRefA = createdA.body.result.structuredContent.order_ref;

    const listB = await callTool("list_orders", { limit: 20 }, bearer(tokenB));
    expect(listB.body.result.isError).toBeFalsy();
    const refsB = (listB.body.result.structuredContent.orders as Array<{ order_ref: string }>).map((o) => o.order_ref);
    expect(refsB).not.toContain(orderRefA);

    const eventsB = await callTool("list_recent_events", { limit: 20 }, bearer(tokenB));
    expect(JSON.stringify(eventsB.body.result.structuredContent.events)).not.toContain(orderRefA);
  });
});
