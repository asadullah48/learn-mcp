import { expect, it } from "vitest";
import { callTool } from "./mcp-client";

// Notes saved by one request must be readable by a later, separate request.
// That only works because they live in KV, not in the Worker's memory.
it("20 concurrent create_note calls each store their own note", async () => {
  const titles = Array.from({ length: 20 }, (_, i) => `Concurrent note ${i + 1}`);
  const created = await Promise.all(titles.map((title) => callTool("create_note", { title, body: title })));
  const ids = created.map(({ body }) => body.result.structuredContent.id as string);
  expect(new Set(ids).size).toBe(20);
  const read = await Promise.all(ids.map((id) => callTool("get_note", { id })));
  read.forEach(({ body }, i) => expect(body.result.structuredContent.title).toBe(titles[i]));
});
