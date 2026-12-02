import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { callTool, mcp, TEST_ORIGIN, useDefaultHeaders } from "./mcp-client";
import { bearer, connect, registerClient, signUp } from "./oauth-helper";

// Every test in this file runs as one signed-in user with their own company.
beforeAll(async () => {
  const user = await signUp("Tester");
  useDefaultHeaders(bearer(await connect(user, await registerClient())));
});


async function create(title: string, tags: string[] = []) {
  const { body } = await callTool("create_note", { title, body: `Body of ${title}`, tags });
  return body.result.structuredContent as { id: string; title: string };
}

describe("step 04 notes tools", () => {
  it("lists the four notes tools plus the admin tool", async () => {
    const { body } = await mcp("tools/list");
    const names = body.result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual(["create_note", "delete_note", "get_note", "list_company_members", "list_notes"]);
  });

  it("sets the right annotations", async () => {
    const { body } = await mcp("tools/list");
    const byName = Object.fromEntries(body.result.tools.map((t: any) => [t.name, t.annotations]));
    expect(byName.list_notes.readOnlyHint).toBe(true);
    expect(byName.get_note.readOnlyHint).toBe(true);
    expect(byName.delete_note.destructiveHint).toBe(true);
    expect(byName.create_note.readOnlyHint).toBe(false);
  });

  it("creates, reads, lists and deletes a note", async () => {
    const note = await create("Karachi Foods: price list", ["karachi-foods"]);
    expect(note.id).toMatch(/[0-9a-f-]{36}/);

    const got = await callTool("get_note", { id: note.id });
    expect(got.body.result.structuredContent.body).toBe("Body of Karachi Foods: price list");

    const listed = await callTool("list_notes", { tag: "karachi-foods" });
    expect(listed.body.result.structuredContent.notes.map((n: any) => n.id)).toContain(note.id);

    const del = await callTool("delete_note", { id: note.id });
    expect(del.body.result.structuredContent.deleted).toBe(true);

    const gone = await callTool("get_note", { id: note.id });
    expect(gone.body.result.isError).toBe(true);
  });

  it("filters list_notes by tag", async () => {
    await create("Lahore Traders visit", ["lahore-traders"]);
    const { body } = await callTool("list_notes", { tag: "no-such-tag" });
    expect(body.result.structuredContent.notes).toEqual([]);
  });

  it("returns a recoverable error for an unknown id", async () => {
    const { body } = await callTool("get_note", { id: crypto.randomUUID() });
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("list_notes");
  });

  it("returns a recoverable error when deleting an unknown id", async () => {
    const { body } = await callTool("delete_note", { id: crypto.randomUUID() });
    expect(body.result.isError).toBe(true);
  });

  it("rejects invalid input through the schema", async () => {
    const badId = await callTool("get_note", { id: "not-a-uuid" });
    expect(badId.body.result?.isError ?? Boolean(badId.body.error)).toBe(true);
    const badTag = await callTool("create_note", { title: "x", body: "y", tags: ["Has Spaces"] });
    expect(badTag.body.result?.isError ?? Boolean(badTag.body.error)).toBe(true);
    const tooLong = await callTool("create_note", { title: "x".repeat(121), body: "y" });
    expect(tooLong.body.result?.isError ?? Boolean(tooLong.body.error)).toBe(true);
  });

  it("answers 404 outside /mcp", async () => {
    const res = await exports.default.fetch(`${TEST_ORIGIN}/nope`);
    expect(res.status).toBe(404);
  });
});
