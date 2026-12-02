import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, mcp } from "./mcp-client";
import { bearer, connect, registerClient, setActiveCompany, signUp } from "./oauth-helper";

async function companyOf(userId: string): Promise<string> {
  const row = await env.AUTH_DB.prepare(`SELECT "organizationId" FROM "member" WHERE "userId" = ?`)
    .bind(userId)
    .first<{ organizationId: string }>();
  return row!.organizationId;
}

async function addMember(orgId: string, userId: string, role: "admin" | "member") {
  await env.AUTH_DB.prepare(
    `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

describe("step 04 tenant isolation", () => {
  it("one user cannot read, list or delete another user's note", async () => {
    const clientId = await registerClient();
    const ali = await signUp("Ali");
    const sara = await signUp("Sara");
    const aliToken = await connect(ali, clientId);
    const saraToken = await connect(sara, clientId);

    const created = await callTool("create_note", { title: "Ali's secret", body: "Only Ali" }, bearer(aliToken));
    const noteId = created.body.result.structuredContent.id as string;

    const read = await callTool("get_note", { id: noteId }, bearer(saraToken));
    expect(read.body.result.isError).toBe(true);

    const list = await callTool("list_notes", {}, bearer(saraToken));
    expect(list.body.result.structuredContent.notes).toEqual([]);

    const resource = await mcp("resources/read", { uri: `note://${noteId}` }, bearer(saraToken));
    expect(resource.body.error).toBeDefined();

    const del = await callTool("delete_note", { id: noteId }, bearer(saraToken));
    expect(del.body.result.isError).toBe(true);

    // Ali's note is still there.
    const still = await callTool("get_note", { id: noteId }, bearer(aliToken));
    expect(still.body.result.structuredContent.title).toBe("Ali's secret");
  });

  it("stores notes under org:<orgId>:user:<userId>:note:<noteId>", async () => {
    const ali = await signUp("Ali");
    const token = await connect(ali, await registerClient());
    const created = await callTool("create_note", { title: "Key check", body: "x" }, bearer(token));
    const noteId = created.body.result.structuredContent.id as string;
    const orgId = await companyOf(ali.userId);
    const stored = await env.NOTES.get(`org:${orgId}:user:${ali.userId}:note:${noteId}`);
    expect(stored).not.toBeNull();
  });

  it("the same user sees different notes in different companies", async () => {
    const clientId = await registerClient();
    const ali = await signUp("Ali");
    const sara = await signUp("Sara");
    const saraCompany = await companyOf(sara.userId);
    await addMember(saraCompany, ali.userId, "member");

    const aliHome = await connect(ali, clientId);
    await callTool("create_note", { title: "Home company note", body: "x" }, bearer(aliHome));

    await setActiveCompany(ali, saraCompany);
    const aliAtSara = await connect(ali, clientId);
    const list = await callTool("list_notes", {}, bearer(aliAtSara));
    expect(list.body.result.structuredContent.notes).toEqual([]);
  });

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
