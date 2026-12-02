import { expect, it } from "vitest";
import { callTool } from "./mcp-client";

// Prompt 5: prove no request data leaks between requests. If the server kept
// per-request data in module scope, concurrent calls could mix up names.
it("20 concurrent greet calls each get their own name back", async () => {
  const names = Array.from({ length: 20 }, (_, i) => `User${i + 1}`);
  const results = await Promise.all(names.map((name) => callTool("greet", { name })));
  results.forEach(({ status, body }, i) => {
    expect(status).toBe(200);
    expect(body.result.structuredContent.greeting).toBe(`Hello, ${names[i]}! Welcome to Stockroom.`);
  });
});
