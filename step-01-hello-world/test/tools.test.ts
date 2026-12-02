import { describe, expect, it } from "vitest";
import { exports } from "cloudflare:workers";
import { callTool, mcp, TEST_ORIGIN } from "./mcp-client";

describe("step 01 tools", () => {
  it("lists exactly the greet and get_time tools", async () => {
    const { body } = await mcp("tools/list");
    const names = body.result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual(["get_time", "greet"]);
  });

  it("greet returns the name in text and structured content", async () => {
    const { body } = await callTool("greet", { name: "Ali" });
    expect(body.result.isError).toBeFalsy();
    expect(body.result.structuredContent.greeting).toContain("Ali");
    expect(body.result.content[0].text).toContain("Ali");
  });

  it("greet rejects an empty name", async () => {
    const { body } = await callTool("greet", { name: "" });
    // The SDK turns a schema failure into a tool error the model can read.
    expect(body.result?.isError ?? Boolean(body.error)).toBe(true);
  });

  it("get_time defaults to UTC", async () => {
    const { body } = await callTool("get_time", {});
    expect(body.result.structuredContent.timezone).toBe("UTC");
    expect(Number.isNaN(Date.parse(body.result.structuredContent.iso))).toBe(false);
  });

  it("get_time accepts an IANA time zone", async () => {
    const { body } = await callTool("get_time", { timezone: "Asia/Karachi" });
    expect(body.result.structuredContent.timezone).toBe("Asia/Karachi");
  });

  it("get_time returns a recoverable error for an unknown zone", async () => {
    const { body } = await callTool("get_time", { timezone: "Mars/Base" });
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("IANA");
  });

  it("answers 404 outside /mcp", async () => {
    const res = await exports.default.fetch(`${TEST_ORIGIN}/nope`);
    expect(res.status).toBe(404);
  });
});
