import { createMcpHandler } from "agents/mcp/server";
import { getAuth } from "./auth";
import { lookupRoute } from "./db";
import { authenticate, MCP_SCOPES } from "./identity";
import { logHttp, withSpan } from "./observability";
import { acceptInvitationPage, consentPage, selectCompanyPage, signInPage } from "./pages";
import { processDeadLetter, processImportMessage } from "./imports";
import { processEventMessage } from "./event-delivery";
import { createServer } from "./server";
import { handleStripeWebhook } from "./billing";
import { createTenantContext, type TenantContext } from "./tenant";

// The real app (index.ts only loads it; see the note there).
// Created ONCE, when the Worker starts. It holds no request data: for each
// request it calls the factory, which builds a fresh McpServer for the
// tenant context that the fetch handler below built and passed in as authInfo.extra.
const mcpHandler = createMcpHandler(
  (ctx) =>
    createServer({
      tenant: ctx.authInfo?.extra?.tenant as TenantContext,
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
          resource_name: "Stockroom sales (learn-mcp step 20)",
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

    // --- Step 20: Stripe tells us about payments here (signature checked inside) ---
    if (url.pathname === "/stripe/webhook" && request.method === "POST") return handleStripeWebhook(request, env, ctx);

    // --- The pages a person sees while connecting ---
    if (request.method === "GET") {
      if (url.pathname === "/sign-in") return signInPage();
      if (url.pathname === "/select-company") return selectCompanyPage();
      if (url.pathname === "/consent") return consentPage();
      if (url.pathname === "/accept-invitation") return acceptInvitationPage();
      // Step 20: where Stripe Checkout sends the user back. They show no
      // data: the plan changes only when the signed webhook arrives.
      if (url.pathname === "/billing/done" || url.pathname === "/billing/cancelled") {
        const done = url.pathname === "/billing/done";
        return new Response(
          done ? "Thank you. Your Stockroom plan changes as soon as Stripe confirms the payment. You can close this tab and ask the chat: what plan are we on?\n" : "Checkout was cancelled. Nothing was charged and your plan is unchanged. You can close this tab.\n",
          { headers: { "content-type": "text/plain; charset=utf-8" } },
        );
      }
    }

    // --- The protected MCP endpoint ---
    if (url.pathname === "/mcp") {
      // Let CORS preflights through; they carry no token.
      if (request.method === "OPTIONS") return mcpHandler(request, env, ctx);
      const started = Date.now();
      const requestId = request.headers.get("cf-ray") ?? crypto.randomUUID();
      const identity = await authenticate(request, env);
      if (identity instanceof Response) {
        logHttp(requestId, request.method, url.pathname, identity.status, Date.now() - started);
        return identity;
      }
      // Step 7: ONE tenant context per request. Its database route is looked
      // up on first use (see tenant.ts), then reused for the whole request.
      const tenant = createTenantContext(identity, requestId, (orgId) => lookupRoute(env, orgId, requestId));
      const response = await mcpHandler.fetch(request, {
        authInfo: {
          token: "verified", // never pass the raw token further than needed
          clientId: "mcp-client",
          // Step 16: the scopes from the verified token; each tool checks its own.
          scopes: identity.scopes,
          extra: { tenant },
        },
      });
      logHttp(requestId, request.method, url.pathname, response.status, Date.now() - started);
      return response;
    }

    if (url.pathname === "/") {
      return new Response("learn-mcp step 20: the MCP endpoint is at /mcp (sign-in required)\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not found", { status: 404 });
  },

  /**
   * Step 12: the queue consumers. Cloudflare calls this with a batch of
   * messages from one queue. Each message is handled on its own: ack() when
   * done (or when retrying can't help), retry() when the database could not
   * be reached, so only that message comes back later. After max_retries the
   * queue moves it to the dead-letter queue, whose consumer marks its rows
   * failed so the import can still finish.
   */
  async queue(batch, env): Promise<void> {
    // Step 15: one Worker consumes two queues; the queue's name says which.
    const events = batch.queue.endsWith("-events");
    const deadLetter = batch.queue.endsWith("-dlq");
    await withSpan(
      "queue.batch",
      { requestId: crypto.randomUUID() },
      async () => {
        for (const message of batch.messages) {
          try {
            if (events) await processEventMessage(env, message.body);
            else if (deadLetter) await processDeadLetter(env, message.body);
            else await processImportMessage(env, message.body);
            message.ack();
          } catch (err) {
            console.error(`queue ${batch.queue} message ${message.id} attempt ${message.attempts} failed:`, err instanceof Error ? err.message : String(err));
            // Wait a little longer after each attempt (10 s, 20 s, 40 s...).
            message.retry({ delaySeconds: Math.min(300, 10 * 2 ** (message.attempts - 1)) });
          }
        }
      },
      { queue: batch.queue, count: batch.messages.length },
    );
  },
} satisfies ExportedHandler<Env, unknown>;
