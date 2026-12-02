import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created ONCE, when the Worker starts. It holds no request data: for each
// request it calls createServer() to build a fresh McpServer.
//
// mcpHandler.notify publishes list-changed events to clients that keep a
// subscriptions/listen stream open on THIS copy of the Worker. Other copies
// have their own in-memory bus, so a client may miss the event. That is
// acceptable here: clients also re-list resources when they need them.
const mcpHandler = createMcpHandler(
  () => createServer({ onNotesChanged: () => mcpHandler.notify.resourcesChanged() }),
  { route: "/mcp" },
);

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }
    if (url.pathname === "/") {
      return new Response("learn-mcp step 03: the MCP endpoint is at /mcp\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
