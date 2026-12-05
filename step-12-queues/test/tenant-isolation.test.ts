import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, mcp } from "./mcp-client";
import { addMember, companyOf } from "./helpers";
import { bearer, connect, registerClient, setActiveCompany, signUp } from "./oauth-helper";

// Roles and membership, re-checked on every request (from step 4). These
// tests need no sales database. The sales-data isolation tests are in
// sales-tools.test.ts.
describe("step 08 roles and membership", () => {
  it("an admin can list company members", async () => {
    const ali = await signUp("Ali");
    const token = await connect(ali, await registerClient());
    const res = await callTool("list_company_members", {}, bearer(token));
    expect(res.body.result.isError).toBeFalsy();
    const emails = res.body.result.structuredContent.members.map((m: { email: string }) => m.email);
    expect(emails).toEqual([ali.email]);
  });

  it("a member gets a 403-style error from the admin-only tool", async () => {
    const clientId = await registerClient();
    const ali = await signUp("Ali");
    const sara = await signUp("Sara");
    const aliCompany = await companyOf(ali.userId);
    await addMember(aliCompany, sara.userId, "member");
    await setActiveCompany(sara, aliCompany);
    const saraToken = await connect(sara, clientId);

    const res = await callTool("list_company_members", {}, bearer(saraToken));
    expect(res.body.result.isError).toBe(true);
    expect(res.body.result.content[0].text).toContain("403");
  });

  it("removing a member blocks their very next request", async () => {
    const clientId = await registerClient();
    const ali = await signUp("Ali");
    const sara = await signUp("Sara");
    const aliCompany = await companyOf(ali.userId);
    await addMember(aliCompany, sara.userId, "member");
    await setActiveCompany(sara, aliCompany);
    const saraToken = await connect(sara, clientId);
    expect((await mcp("tools/list", {}, bearer(saraToken))).status).toBe(200);

    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?`)
      .bind(sara.userId, aliCompany)
      .run();
    expect((await mcp("tools/list", {}, bearer(saraToken))).status).toBe(403);
  });

  it("demoting an admin removes admin rights on the next request", async () => {
    const ali = await signUp("Ali");
    const token = await connect(ali, await registerClient());
    const aliCompany = await companyOf(ali.userId);
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`)
      .bind(ali.userId, aliCompany)
      .run();
    const res = await callTool("list_company_members", {}, bearer(token));
    expect(res.body.result.isError).toBe(true);
  });
});
