import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { errorTypeOf, logHttp, withSpan } from "../src/observability";
import { bearer, connect, registerClient, signUp } from "./oauth-helper";
import { callTool, mcp, useDefaultHeaders } from "./mcp-client";
import { companyOf, hasTestDb, insertFixture } from "./helpers";

let orgA = "";
let tokenA = "";

beforeAll(async () => {
  const userA = await signUp("ObsTester");
  orgA = await companyOf(userA.userId);
  tokenA = await connect(userA, await registerClient());
  useDefaultHeaders(bearer(tokenA));
  if (hasTestDb) await insertFixture(orgA);
});

describe("step 17 observability: spans and HTTP logs", () => {
  it("withSpan emits one JSON span with ok=true, duration, org and request", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" ")));
    const val = await withSpan(
      "db.transaction",
      { requestId: "req-123", orgId: "org-abc" },
      async () => 42,
      { tier: "shared" },
    );
    expect(val).toBe(42);
    const span = logs.map((l) => JSON.parse(l)).find((x) => x.type === "span");
    expect(span).toMatchObject({
      type: "span",
      span: "db.transaction",
      request: "req-123",
      org: "org-abc",
      ok: true,
      meta: { tier: "shared" },
    });
    expect(typeof span.ms).toBe("number");
  });

  it("withSpan emits ok=false and errorType on failure without leaking error message or secrets", async () => {
    const errs: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void errs.push(a.map(String).join(" ")));
    class CustomDbTimeout extends Error {}
    await expect(
      withSpan("db.lookup_route", { requestId: "req-err", orgId: "org-abc" }, async () => {
        throw new CustomDbTimeout(`secret-token-leak-${env.BETTER_AUTH_SECRET}`);
      }),
    ).rejects.toThrow();
    const span = errs.map((l) => JSON.parse(l)).find((x) => x.type === "span");
    expect(span).toMatchObject({
      type: "span",
      span: "db.lookup_route",
      request: "req-err",
      org: "org-abc",
      ok: false,
      errorType: "CustomDbTimeout",
    });
    expect(errs.join("\n")).not.toContain("secret-token-leak");
    expect(errs.join("\n")).not.toContain(env.BETTER_AUTH_SECRET);
  });

  it("logHttp logs path without query string or credentials", () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" ")));
    logHttp("ray-1", "POST", "/mcp", 200, 17);
    const parsed = JSON.parse(logs[0]);
    expect(parsed).toEqual({
      type: "http",
      at: expect.any(String),
      request: "ray-1",
      method: "POST",
      path: "/mcp",
      status: 200,
      ms: 17,
    });
  });

  it("errorTypeOf falls back cleanly for non-Error values", () => {
    expect(errorTypeOf(new TypeError("x"))).toBe("TypeError");
    expect(errorTypeOf("plain-string")).toBe("Error");
  });

  it("an authenticated MCP tool call emits both an audit line and an http line", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" ")));
    const res = await callTool("view_draft");
    expect(res.status).toBe(200);
    const parsed = logs.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
    expect(parsed.some((x) => x.type === "audit" && x.tool === "view_draft" && x.outcome === "ok")).toBe(true);
    expect(parsed.some((x) => x.type === "http" && x.path === "/mcp" && x.status === 200)).toBe(true);
  });

  it.skipIf(!hasTestDb)("database-backed tool call emits db.lookup_route and db.transaction spans sharing the same requestId", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" ")));
    const res = await callTool("list_orders", { limit: 5 });
    expect(res.body.result.isError).toBeFalsy();
    const entries = logs.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
    const audit = entries.find((x) => x.type === "audit" && x.tool === "list_orders");
    const lookupSpan = entries.find((x) => x.type === "span" && x.span === "db.lookup_route");
    const txSpan = entries.find((x) => x.type === "span" && x.span === "db.transaction");
    expect(audit).toBeTruthy();
    expect(lookupSpan?.request).toBe(audit.request);
    expect(txSpan?.request).toBe(audit.request);
    expect(txSpan?.org).toBe(orgA);
  });
});
