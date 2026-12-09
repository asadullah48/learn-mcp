import { verifyBearerToken } from "better-auth/oauth2";
import { getAuth } from "./auth";

/**
 * Who is calling, as our tools see it. Built once per request from the
 * VERIFIED access token plus a fresh database lookup. Tools never accept a
 * user or company id as input: they only ever use this object.
 */
export interface Identity {
  userId: string;
  /** The company (tenant) chosen when the user connected the client. */
  orgId: string;
  /** Current role in that company, read from D1 on every request. */
  role: "admin" | "member";
}

/** Step 16: the identity plus the OAuth scopes the user granted this client. */
export interface Caller extends Identity {
  scopes: string[];
}

export { MCP_SCOPES } from "./security/scope-list";
import { MCP_SCOPES } from "./security/scope-list";

/** The URL of the protected-resource metadata document for /mcp (RFC 9728). */
export function resourceMetadataUrl(origin: string): string {
  return `${origin}/.well-known/oauth-protected-resource/mcp`;
}

/**
 * 401 with the header MCP clients use to discover our auth server. With no
 * token at all, RFC 6750 says to send no error code; a bad token gets
 * error="invalid_token".
 */
export function unauthorized(origin: string, description: string, hadToken = true): Response {
  const error = hadToken ? `, error="invalid_token", error_description="${description.replace(/"/g, "'")}"` : "";
  // Step 16: name the scopes to ask for, so a client requests inventory:read and inventory:write.
  const challenge = `Bearer resource_metadata="${resourceMetadataUrl(origin)}", scope="${MCP_SCOPES.join(" ")}"${error}`;
  return Response.json(
    { error: hadToken ? "invalid_token" : "unauthorized", error_description: description },
    { status: 401, headers: { "WWW-Authenticate": challenge } },
  );
}

function forbidden(description: string): Response {
  return Response.json({ error: "forbidden", error_description: description }, { status: 403 });
}

/**
 * Checks the bearer token on a /mcp request and returns the caller's
 * identity, or a 401/403 Response to send back.
 */
export async function authenticate(request: Request, env: Env): Promise<Caller | Response> {
  const origin = env.BETTER_AUTH_URL;
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return unauthorized(origin, "Sign in to use this MCP server.", false);

  const auth = await getAuth(env);
  let payload: Record<string, unknown>;
  try {
    payload = await verifyBearerToken(match[1], {
      verifyOptions: {
        // The token must come from OUR auth server and be meant for THIS endpoint.
        issuer: `${origin}/api/auth`,
        audience: `${origin}/mcp`,
      },
      // Read the public keys in-process instead of fetching our own URL.
      jwksFetch: async () => auth.api.getJwks(),
    });
  } catch {
    return unauthorized(origin, "The access token is invalid or expired. Sign in again.");
  }

  const userId = typeof payload.sub === "string" ? payload.sub : undefined;
  const orgId = typeof payload.org_id === "string" ? payload.org_id : undefined;
  if (!userId || !orgId) return unauthorized(origin, "The access token has no user or company. Reconnect and pick a company.");

  // Re-check membership and role on EVERY request, so removing or demoting
  // someone takes effect on their next call, not when their token expires.
  const role = await currentRole(env, orgId, userId);
  if (!role) return forbidden("You are no longer a member of this company.");
  // Step 16: the scopes are checked per tool (src/security/scopes.ts).
  const scopes = typeof payload.scope === "string" ? payload.scope.split(" ").filter(Boolean) : [];
  return { userId, orgId, role, scopes };
}

/**
 * The user's role in the company RIGHT NOW, read from D1, or null when they
 * are not a member. Requests use it on every call; from step 12, background
 * work (queue consumers, Workflows) calls it again right before each write,
 * because the person may have been removed or demoted since the work began.
 */
export async function currentRole(env: Env, orgId: string, userId: string): Promise<"admin" | "member" | null> {
  const member = await env.AUTH_DB.prepare(`SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ?`)
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!member) return null;
  // Better Auth may store several roles as "admin,member". Owner counts as admin.
  const roles = member.role.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}
