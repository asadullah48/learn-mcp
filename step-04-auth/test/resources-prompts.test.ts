import { beforeAll, describe, expect, it } from "vitest";
import { callTool, mcp, useDefaultHeaders } from "./mcp-client";
import { bearer, connect, registerClient, signUp } from "./oauth-helper";

// Every test in this file runs as one signed-in user with their own company.
beforeAll(async () => {
  const user = await signUp("Tester");
  useDefaultHeaders(bearer(await connect(user, await registerClient())));
});


async function create(title: string, tags: string[] = []) {
  const { body } = await callTool("create_note", { title, body: `Body of ${title}`, tags });
  return body.result.structuredContent as { id: string };
}

describe("step 03 resources", () => {
  it("advertises the note://{id} resource template", async () => {
    const { body } = await mcp("resources/templates/list");
    const templates = body.result.resourceTemplates.map((t: any) => t.uriTemplate);
    expect(templates).toContain("note://{id}");
  });

  it("lists a new note as a resource", async () => {
    const note = await create("Resource listing test");
    const { body } = await mcp("resources/list");
    const uris = body.result.resources.map((r: any) => r.uri);
    expect(uris).toContain(`note://${note.id}`);
  });

  it("reads a note's text through resources/read", async () => {
    const note = await create("Readable note", ["karachi-foods"]);
    const { body } = await mcp("resources/read", { uri: `note://${note.id}` });
    const text = body.result.contents[0].text as string;
    expect(text).toContain("# Readable note");
    expect(text).toContain("Body of Readable note");
    expect(text).toContain("karachi-foods");
  });

  it("returns a not-found error for an unknown note", async () => {
    const { body } = await mcp("resources/read", { uri: `note://${crypto.randomUUID()}` });
    expect(body.error).toBeDefined();
  });

  it("drops a deleted note from the resource list", async () => {
    const note = await create("Soon deleted");
    await callTool("delete_note", { id: note.id });
    const { body } = await mcp("resources/list");
    expect(body.result.resources.map((r: any) => r.uri)).not.toContain(`note://${note.id}`);
  });
});

describe("step 03 prompt", () => {
  it("lists summarize_notes with an optional tag argument", async () => {
    const { body } = await mcp("prompts/list");
    const prompt = body.result.prompts.find((p: any) => p.name === "summarize_notes");
    expect(prompt).toBeDefined();
    const tagArg = prompt.arguments.find((a: any) => a.name === "tag");
    expect(tagArg.required).toBeFalsy();
  });

  it("builds a message that tells the model to use the notes tools", async () => {
    const { body } = await mcp("prompts/get", { name: "summarize_notes", arguments: { tag: "karachi-foods" } });
    const text = body.result.messages[0].content.text as string;
    expect(text).toContain("list_notes");
    expect(text).toContain("karachi-foods");
  });

  it("works without a tag", async () => {
    const { body } = await mcp("prompts/get", { name: "summarize_notes", arguments: {} });
    expect(body.result.messages[0].content.text).toContain("Summarize all my account notes");
  });
});
