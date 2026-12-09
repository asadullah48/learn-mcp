import { MCP_SCOPES } from "./security/scope-list";
import { oauthProvider } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins/jwt";
import { organization } from "better-auth/plugins/organization";

/**
 * Better Auth, configured as the OAuth 2.1 authorization server for our MCP
 * server. Claude and ChatGPT send the user here to sign in; we hand them an
 * access token that /mcp checks on every request.
 *
 * All auth data lives in D1 (env.AUTH_DB). Nothing is kept in memory, so
 * the auth instance is built per request from env.
 */
export function createAuth(env: Env) {
  const auth = betterAuth({
    // Where Better Auth is reachable (also the token "issuer").
    baseURL: env.BETTER_AUTH_URL,
    basePath: "/api/auth",
    // Signs cookies and tokens. A secret: .dev.vars locally, `wrangler secret put` in production.
    secret: env.BETTER_AUTH_SECRET,
    // Better Auth talks to D1 directly through its built-in D1 dialect.
    database: env.AUTH_DB,
    // Simple sign-in for the bootcamp. Per-company SSO is optional in step 7 and
    // not built here (see TENANCY.md).
    emailAndPassword: { enabled: true, minPasswordLength: 10 },
    // Rate-limit counters go in D1, not memory, because memory is per Worker copy.
    // Only the automated tests turn it off (AUTH_RATE_LIMIT=off in vitest.config.ts).
    rateLimit: { enabled: env.AUTH_RATE_LIMIT !== "off", storage: "database" },
    // Only our own pages may start sign-in flows.
    trustedOrigins: [env.BETTER_AUTH_URL],
    plugins: [
      // Companies (tenants) and roles. The creator of a company is its admin.
      organization({ creatorRole: "admin" }),
      // Signs access tokens as JWTs, so /mcp can check them with the public key.
      jwt(),
      oauthProvider({
        loginPage: "/sign-in",
        consentPage: "/consent",
        // The only API these tokens are for: our MCP endpoint.
        resources: [`${env.BETTER_AUTH_URL}/mcp`],
        // Every client that registers itself may ask for tokens for /mcp, and nothing else.
        clientRegistrationDefaultResources: [`${env.BETTER_AUTH_URL}/mcp`],
        clientRegistrationAllowedResources: [`${env.BETTER_AUTH_URL}/mcp`],
        // Step 16: inventory:read and inventory:write are the per-tool scopes (src/security/scopes.ts).
        scopes: MCP_SCOPES,
        // MCP clients register themselves. Claude and ChatGPT use Dynamic Client
        // Registration today; see NOTES.md about Client ID Metadata Documents.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationRequirePKCE: true,
        // The company chosen when the user connected is the session's active
        // company. It is stored with the consent and copied into the token.
        postLogin: {
          page: "/select-company",
          // Step 7: show the company picker when the user has no active
          // company, or belongs to more than one. On the way back from the
          // picker (isContinuation) never show it again: asking again there
          // is what makes a picker loop once deployed.
          shouldRedirect: async ({ session, isContinuation }) => {
            if (isContinuation) return false;
            if (!session.activeOrganizationId) return true;
            const row = await env.AUTH_DB.prepare(`SELECT count(*) AS n FROM "member" WHERE "userId" = ?`)
              .bind(session.userId)
              .first<{ n: number }>();
            return (row?.n ?? 0) > 1;
          },
          consentReferenceId: ({ session }) => (session.activeOrganizationId as string | undefined) ?? undefined,
        },
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),
      }),
    ],
    databaseHooks: {
      user: {
        create: {
          // First sign-up: give the user a personal company where they are admin.
          after: async (user) => {
            const org = await auth.api.createOrganization({
              body: {
                name: `${user.name || user.email}'s company`,
                slug: `personal-${user.id.toLowerCase()}`,
                userId: user.id,
              },
            });
            // On sign-up Better Auth may create the first session before this
            // hook runs, so make the new company active on it too.
            if (org) {
              await env.AUTH_DB.prepare(
                `UPDATE "session" SET "activeOrganizationId" = ? WHERE "userId" = ? AND "activeOrganizationId" IS NULL`,
              )
                .bind(org.id, user.id)
                .run();
            }
          },
        },
      },
      session: {
        create: {
          // Every new session starts in the user's first company, so the
          // OAuth consent knows which company the token is for.
          before: async (session) => {
            const row = await env.AUTH_DB.prepare(
              `SELECT "organizationId" FROM "member" WHERE "userId" = ? ORDER BY "createdAt" LIMIT 1`,
            )
              .bind(session.userId)
              .first<{ organizationId: string }>();
            return { data: { ...session, activeOrganizationId: row?.organizationId ?? null } };
          },
        },
      },
    },
  });
  return auth;
}

export type Auth = ReturnType<typeof createAuth>;

/**
 * Creates Better Auth for this request and waits until its setup is done.
 * Setup reads the database; on Workers that I/O belongs to the request that
 * started it, so we always finish it here, inside the same request.
 * (Without this, a later request can hang waiting on an earlier one.)
 */
export async function getAuth(env: Env): Promise<Auth> {
  const auth = createAuth(env);
  await auth.$context;
  return auth;
}
