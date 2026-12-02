import { createMcpHandler } from "agents/mcp/server";
import { getAuth } from "./auth";
import { authenticate, MCP_SCOPES, type Identity } from "./identity";
import { consentPage, selectCompanyPage, signInPage } from "./pages";
import { createServer } from "./server";

// The real app (index.ts only loads it; see the note there).
// Created ONCE, when the Worker starts. It holds no request data: for each
// request it calls the factory, which builds a fresh McpServer for the
// identity that the fetch handler below verified and passed in as authInfo.extra.
const mcpHandler = createMcpHandler(
  (ctx) =>
    createServer({
      identity: ctx.authInfo?.extra?.identity as Identity,
      onNotesChanged: () => mcpHandler.notify.resourcesChanged(),
    }),
  { route: "/mcp" },
);

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const origin = env.BETTER_AUTH_URL;
    // Better Auth is built only on routes that use it (getAuth waits for its
    // setup to finish inside this request; see auth.ts).

    // --- OAuth discovery: how Claude and ChatGPT find our auth server ---
    if (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      // RFC 9728: "this /mcp endpoint is protected by that auth server".
      return Response.json(
        {
          resource: `${origin}/mcp`,
          authorization_servers: [`${origin}/api/auth`],
          scopes_supported: MCP_SCOPES,
          bearer_methods_supported: ["header"],
          resource_name: "Stockroom notes (learn-mcp step 04)",
        },
        { headers: { "access-control-allow-origin": "*" } },
      );
    }
    // RFC 8414: clients look for the auth server's metadata at the site root,
    // with the issuer's path (/api/auth) appended. Better Auth serves it under
    // /api/auth/.well-known/..., so we forward these paths there.
    for (const doc of ["oauth-authorization-server", "openid-configuration"]) {
      if (url.pathname === `/.well-known/${doc}` || url.pathname === `/.well-known/${doc}/api/auth`) {
        return (await getAuth(env)).handler(new Request(`${origin}/api/auth/.well-known/${doc}`, { headers: request.headers }));
      }
    }

    // --- Better Auth's own endpoints (sign-in, OAuth, organizations) ---
    if (url.pathname.startsWith("/api/auth/")) return (await getAuth(env)).handler(request);

    // --- The pages a person sees while connecting ---
    if (request.method === "GET") {
      if (url.pathname === "/sign-in") return signInPage();
      if (url.pathname === "/select-company") return selectCompanyPage();
      if (url.pathname === "/consent") return consentPage();
    }

    // --- The protected MCP endpoint ---
    if (url.pathname === "/mcp") {
      // Let CORS preflights through; they carry no token.
      if (request.method === "OPTIONS") return mcpHandler(request, env, ctx);
      const identity = await authenticate(request, env);
      if (identity instanceof Response) return identity;
      return mcpHandler.fetch(request, {
        authInfo: {
          token: "verified", // never pass the raw token further than needed
          clientId: "mcp-client",
          scopes: [],
          extra: { identity },
        },
      });
    }

    if (url.pathname === "/") {
      return new Response("learn-mcp step 04: the MCP endpoint is at /mcp (sign-in required)\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
