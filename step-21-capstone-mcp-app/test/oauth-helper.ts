import { exports } from "cloudflare:workers";
import { TEST_ORIGIN } from "./mcp-client";

/**
 * Drives the same OAuth flow Claude or ChatGPT runs when you add the
 * connector, but with plain fetch calls: create an account, register an MCP
 * client, authorize (with PKCE), consent, and swap the code for a token.
 */

const REDIRECT_URI = "https://client.example/callback";

export async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return exports.default.fetch(`${TEST_ORIGIN}${path}`, { redirect: "manual", ...init });
}

export function json(body: unknown, cookie?: string): RequestInit {
  const headers: Record<string, string> = { "content-type": "application/json", origin: TEST_ORIGIN };
  if (cookie) headers.cookie = cookie;
  return { method: "POST", headers, body: JSON.stringify(body) };
}

function cookieFrom(res: Response): string {
  const raw = res.headers.get("set-cookie") ?? "";
  const match = /(__Secure-better-auth\.session_token|better-auth\.session_token)=[^;]+/.exec(raw);
  if (!match) throw new Error(`no session cookie (status ${res.status})`);
  return match[0];
}

export interface TestUser {
  userId: string;
  email: string;
  cookie: string;
}

export async function signUp(name: string, email = `${name.toLowerCase()}-${crypto.randomUUID().slice(0, 8)}@example.com`): Promise<TestUser> {
  const res = await call("/api/auth/sign-up/email", json({ name, email, password: "a-long-test-password" }));
  if (!res.ok) throw new Error(`sign-up failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { user: { id: string } };
  return { userId: body.user.id, email, cookie: cookieFrom(res) };
}

export async function setActiveCompany(user: TestUser, organizationId: string): Promise<void> {
  const res = await call("/api/auth/organization/set-active", json({ organizationId }, user.cookie));
  if (!res.ok) throw new Error(`set-active failed: ${res.status} ${await res.text()}`);
}

export async function registerClient(): Promise<string> {
  const res = await call(
    "/api/auth/oauth2/register",
    json({
      client_name: "Test MCP client",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  );
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { client_id: string }).client_id;
}

async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return { verifier, challenge };
}

/** Runs authorize → consent → token for a signed-in user. Returns the access token. */
export async function connect(user: TestUser, clientId: string, scope = "openid profile email offline_access inventory:read inventory:write"): Promise<string> {
  const { verifier, challenge } = await pkce();
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope,
    state: "test-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${TEST_ORIGIN}/mcp`,
  });
  const authorize = await call(`/api/auth/oauth2/authorize?${query}`, { headers: { cookie: user.cookie } });
  let location = authorize.headers.get("location") ?? "";
  // Step 7: a user in two or more companies sees the company picker first.
  // Like the page, pick (the session's active company, set by the test) and
  // continue; the continuation must never send us back to the picker.
  if (location.startsWith("/select-company")) {
    const oauthQuery = new URL(location, TEST_ORIGIN).search.slice(1);
    const next = await call("/api/auth/oauth2/continue", json({ postLogin: true, oauth_query: oauthQuery }, user.cookie));
    location = ((await next.json()) as { url: string }).url;
    if (location.includes("/select-company")) throw new Error("company picker loop: sent back to /select-company");
  }
  if (location.startsWith("/consent") || location.includes("/consent?")) {
    const oauthQuery = new URL(location, TEST_ORIGIN).search.slice(1);
    const consent = await call("/api/auth/oauth2/consent", json({ accept: true, oauth_query: oauthQuery }, user.cookie));
    location = ((await consent.json()) as { url: string }).url;
  }
  const code = new URL(location).searchParams.get("code");
  if (!code) throw new Error(`no authorization code, got redirect: ${location}`);

  const token = await call("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: verifier,
      resource: `${TEST_ORIGIN}/mcp`,
    }),
  });
  const body = (await token.json()) as { access_token?: string };
  if (!body.access_token) throw new Error(`token exchange failed: ${JSON.stringify(body)}`);
  return body.access_token;
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
