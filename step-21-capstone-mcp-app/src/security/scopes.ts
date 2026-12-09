/**
 * Step 16: OAuth scopes per tool (least privilege).
 *
 * Two scopes, granted when the user connects a client:
 *   inventory:read   every read-only tool
 *   inventory:write  every tool that changes something
 * A token without inventory:write can still read, but every write tool answers
 * with a scope challenge (HTTP 403, error="insufficient_scope", naming the
 * scope), so the client can ask the user to grant it.
 *
 * What requireScopes() checks, and what it leaves to us:
 *   - It checks ONLY that the token's scopes contain the named scope. The
 *     scopes come from authInfo.scopes, which worker.ts fills from the
 *     VERIFIED token (identity.ts).
 *   - It does NOT know roles. "Only an admin may remove members" is still our
 *     own check, against the database, on every request (identity.ts and
 *     members.ts). A scope says what the CLIENT may do for the user; the role
 *     says what the USER may do in this company. Both must allow it.
 */
import { requireScopes, type McpServer, type ToolAnnotations } from "@modelcontextprotocol/server";

export const READ_SCOPE = "inventory:read";
export const WRITE_SCOPE = "inventory:write";

const needsRead = requireScopes(READ_SCOPE);
const needsWrite = requireScopes(WRITE_SCOPE);

/** The scope a tool needs, from its annotations: read-only tools need read. */
export function scopeFor(annotations: ToolAnnotations | undefined): string {
  return annotations?.readOnlyHint === true ? READ_SCOPE : WRITE_SCOPE;
}

/**
 * Makes every tool registered on this server (including MCP Apps tools,
 * which registerAppTool registers through server.registerTool) require its
 * scope. Called once, right after the server is created and before any tool
 * is registered, so no tool can be added without a scope.
 */
export function requireScopesForEveryTool(server: McpServer): void {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  (server as { registerTool: unknown }).registerTool = (name: string, config: { annotations?: ToolAnnotations }, cb: unknown) =>
    register(name, { ...config, scopeChallenge: scopeFor(config.annotations) === READ_SCOPE ? needsRead : needsWrite }, cb);
}
