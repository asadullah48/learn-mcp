Live MCP URL: https://learn-mcp-step-01.asadullah-mcp.workers.dev/mcp
Done when: the deployed MCP endpoint answers at /mcp, both tools appear and work in a client, and concurrent greetings stay separate.

# Step 01 notes: Hello World MCP server

## What is here

| File | What it does |
| --- | --- |
| `src/index.ts` | The Worker entry. Creates the MCP handler **once** (module level) and sends `/mcp` requests to it. |
| `src/server.ts` | `createServer()` builds a **new** `McpServer` for every request and registers `greet` and `get_time`. |
| `test/mcp-client.ts` | A tiny helper that sends MCP 2026-07-28 requests to the Worker inside tests. |
| `test/tools.test.ts` | Checks the tool list, both tools, bad input and the 404 page. |
| `test/stateless.test.ts` | Sends 20 `greet` calls at the same time and checks each gets its own name back. |
| `wrangler.jsonc` | Worker name `learn-mcp-step-01`, `compatibility_date` 2026-12-01, no `nodejs_compat` flag. |
| `tsconfig.json` | Strict TypeScript 7, type-check only (`noEmit`), `moduleResolution: "bundler"`. |
| `vitest.config.ts` | Runs tests inside the real Workers runtime with `@cloudflare/vitest-plugin`. |
| `package.json` | Pinned versions. `allowScripts` lets npm 12 run the install scripts of `esbuild` and `workerd` only. |

## Run, test and deploy (PowerShell, inside `step-01-hello-world`)

```powershell
npm install          # first time only
npm run typecheck    # wrangler types && tsc
npm test             # vitest run
npm run dev          # local server at http://localhost:8787/mcp
```

Inspect it locally: in a second window run `npx @modelcontextprotocol/inspector`, choose **Streamable HTTP**, URL `http://localhost:8787/mcp`, then **List tools** and call each tool.

Deploy (only when you are ready, it publishes a public URL):

```powershell
npx wrangler whoami   # check which account you are logged in to
npx wrangler login    # only if whoami says you are not logged in
npm run deploy
```

The MCP URL for clients is the `https://learn-mcp-step-01.<subdomain>.workers.dev` address Wrangler prints, plus `/mcp`.

Connect it: Claude **Customize → Connectors → +** (Claude Free allows only one custom connector, so remove the previous step's first), paste the URL. ChatGPT: desktop app **Settings → Plugins → MCPs** (Streamable HTTP; works on ChatGPT Free), add a custom MCP server with the same URL. Test prompt: "Use the greet tool to greet Ali." Then: "What time is it in Karachi?"

## Test results

| Where | Command | Result |
| --- | --- | --- |
| Claude's Linux sandbox, 2026-12-01 | `npm test` | **8 passed, 0 failed** (2 test files) |
| Claude's Linux sandbox, 2026-12-01 | `npm run typecheck` | passed, 0 errors |
| Your Windows PC | `npm test` | _not run yet: fill in your own numbers_ |

This step has no database, so there is only one test count (no "with database" run).

## Why the server is built per request (prompt 5)

If the `McpServer` were created once at module level, every request handled by that copy of the Worker would share one object. Requests that arrive at the same time could then overwrite each other's in-progress state, and the next request might reach a different copy that never saw the first. Building a fresh server per request means no request can see another's data. The 20-concurrent-calls test checks this.

## Screenshots (you take these, Claude must not make them)

Save in this folder:

- `step-01-hello-world/claude.png`: Claude calling `greet`
- `step-01-hello-world/chatgpt.png`: ChatGPT calling `greet`

Crop out anything private.

## 5-minute lesson

A remote MCP server is just a web endpoint (`/mcp`) that answers JSON-RPC messages. Since the 2026-07-28 spec there is no handshake: each request carries its protocol version in `_meta` and the `MCP-Protocol-Version` header. The handler also still accepts older 2025-style requests, which many clients send today.

## To learn later (be honest with yourself)

This code was **drafted by AI (Claude)** and tested only in Claude's Linux sandbox. Before you tag `step-01-done`, you still need to:

- [ ] Run `npm install`, `npm run typecheck` and `npm test` on your Windows PC and write your own numbers in the table above.
- [ ] Run `npm run dev` and call both tools from the MCP Inspector yourself.
- [ ] Deploy, then call `greet` from Claude and ChatGPT and take the two screenshots.
- [ ] Explain in your own words: why `createMcpHandler` is at module level but `createServer()` runs per request.
- [ ] Explain why `get_time` returns `isError: true` instead of throwing for a bad time zone.
- [ ] Read `test/mcp-client.ts` and understand the `Mcp-Method` and `MCP-Protocol-Version` headers.

## Reflection

- What I learned: An MCP server exposes tools through a web endpoint. Creating a fresh server for each request keeps one request separate from another.
- What was hard, and how I got past it: Understanding why the handler can be created once while the MCP server is created per request. I followed the request flow in the Worker files and checked how the concurrency test verifies separate responses.
- What I will learn next on my own: I will learn how to design clear tool names, descriptions, and input schemas, then check how they help a model choose the right tool.
