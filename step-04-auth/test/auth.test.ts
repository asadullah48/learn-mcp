import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, mcp, TEST_ORIGIN } from "./mcp-client";
import { bearer, connect, registerClient, signUp } from "./oauth-helper";

describe("step 04 auth: discovery and 401", () => {
  it("rejects /mcp without a token and points to the resource metadata", async () => {
    const { status } = await mcp("tools/list");
    expect(status).toBe(401);
    const res = await exports.default.fetch(`${TEST_ORIGIN}/mcp`, { method: "POST", body: "{}" });
    await res.text(); // always read a body, or the test runtime can stall
    expect(res.headers.get("www-authenticate")).toContain(
      `resource_metadata="${TEST_ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it("publishes protected-resource metadata naming our auth server", async () => {
    const res = await exports.default.fetch(`${TEST_ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    const body = (await res.json()) as { resource: string; authorization_servers: string[] };
    expect(body.resource).toBe(`${TEST_ORIGIN}/mcp`);
    expect(body.authorization_servers).toEqual([`${TEST_ORIGIN}/api/auth`]);
  });

  it("publishes authorization-server metadata with PKCE and registration", async () => {
    const res = await exports.default.fetch(`${TEST_ORIGIN}/.well-known/oauth-authorization-server/api/auth`);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.issuer).toBe(`${TEST_ORIGIN}/api/auth`);
    expect(body.code_challenge_methods_supported).toContain("S256");
    expect(body.registration_endpoint).toBe(`${TEST_ORIGIN}/api/auth/oauth2/register`);
  });

  it("rejects a forged token", async () => {
    const { status } = await mcp("tools/list", {}, bearer("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.bad"));
    expect(status).toBe(401);
  });

  it("rejects a token that is not even a JWT", async () => {
    const { status } = await mcp("tools/list", {}, bearer("not-a-jwt"));
    expect(status).toBe(401);
  });

  it("rejects a token meant for another API (wrong audience)", async () => {
    // A real session token from sign-up is not an access token for /mcp.
    const { signUp } = await import("./oauth-helper");
    const ali = await signUp("Ali");
    const sessionToken = ali.cookie.split("=")[1].split(".")[0];
    const { status } = await mcp("tools/list", {}, bearer(sessionToken));
    expect(status).toBe(401);
  });

  it("serves the sign-in, consent and company pages", async () => {
    for (const path of ["/sign-in", "/consent", "/select-company"]) {
      const res = await exports.default.fetch(`${TEST_ORIGIN}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      await res.text();
    }
  });
});

describe("step 04 auth: signed-in user", () => {
  it("gives a first-time user a personal company where they are admin", async () => {
    const ali = await signUp("Ali");
    const row = await env.AUTH_DB.prepare(`SELECT "role" FROM "member" WHERE "userId" = ?`)
      .bind(ali.userId)
      .first<{ role: string }>();
    expect(row?.role).toBe("admin");
  });

  it("issues a token that /mcp accepts, and the user's notes work", async () => {
    const ali = await signUp("Ali");
    const token = await connect(ali, await registerClient());
    const list = await mcp("tools/list", {}, bearer(token));
    expect(list.status).toBe(200);
    expect(list.body.result.tools.map((t: { name: string }) => t.name)).toContain("list_company_members");

    const created = await callTool("create_note", { title: "Karachi Foods", body: "Price list Friday" }, bearer(token));
    expect(created.body.result.isError).toBeFalsy();
  });

  it("also accepts an older 2025-style request with the same token", async () => {
    const ali = await signUp("Ali");
    const token = await connect(ali, await registerClient());
    const res = await exports.default.fetch(`${TEST_ORIGIN}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...bearer(token) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_notes", arguments: {} } }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("There are no notes yet");
  });
});
