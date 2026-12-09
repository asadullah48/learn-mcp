/**
 * The OAuth scopes this server offers (step 16). Kept in a file with no
 * imports, so auth.ts and identity.ts can both use it without a cycle.
 * inventory:read and inventory:write are checked per tool (src/security/scopes.ts).
 */
export const MCP_SCOPES = ["openid", "profile", "email", "offline_access", "inventory:read", "inventory:write"];
