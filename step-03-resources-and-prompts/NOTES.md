Live MCP URL: https://learn-mcp-step-03.asadullah-mcp.workers.dev/mcp
Done when: notes can be read through the resource API, the summarize_notes prompt is available from the server, and client support is recorded accurately.

# Step 03 notes: Resources and prompts

## What changed from step 2

| File | Change |
| --- | --- |
| `src/server.ts` | Adds the `note://{id}` resource template (list + read) and the `summarize_notes` prompt. `create_note` and `delete_note` now call `onNotesChanged`. |
| `src/index.ts` | Passes `onNotesChanged` to `createServer`, which calls `mcpHandler.notify.resourcesChanged()`. |
| `test/resources-prompts.test.ts` | 8 new tests for resources and the prompt. |
| `wrangler.jsonc` | Worker renamed to `learn-mcp-step-03`. Put your KV id in again (you can reuse step 2's namespace or create a new one). |

## Run, test and deploy (inside `step-03-resources-and-prompts`)

```powershell
npm install
npm run typecheck
npm test
npm run dev
npm run deploy
```

## Test results

| Where | Command | Result |
| --- | --- | --- |
| Claude's Linux sandbox, 2026-12-01 | `npm test` | **17 passed, 0 failed** (3 test files) |
| Claude's Linux sandbox, 2026-12-01 | `npm run typecheck` | passed, 0 errors |
| Your Windows PC | `npm test` | _not run yet: fill in your own numbers_ |

No database in this step; KV is simulated locally in tests.

**List-changed notification: checked by hand, not by an automated test.** In the sandbox, Claude ran `npm run dev`, opened a `subscriptions/listen` stream with curl, then created a note in a second request. The stream received `notifications/subscriptions/acknowledged` and then `notifications/resources/list_changed`. An automated Vitest version failed with the Workers error "Cannot perform I/O on behalf of a different request", because inside the test runner both requests share one context, so it was removed rather than faked.

## The three primitives: who controls each

| Primitive | Who picks it | In this server |
| --- | --- | --- |
| Tool | the **model** | `list_notes`, `get_note`, `create_note`, `delete_note` |
| Resource | the **app or user** (attach it) | `note://{id}`: one note as markdown |
| Prompt | the **user** (from a menu) | `summarize_notes` (optional `tag`) |

## Tool, resource or prompt? (prompt 5)

| Feature | Is a | Why |
| --- | --- | --- |
| List notes | tool | The model decides when it needs the list, and it pages with a cursor. |
| Read one note | tool **and** resource | Tool so the model can fetch it; resource so a person can attach a note on purpose. Same data, two doors. |
| Create note | tool | It changes data, so only a tool (with annotations) fits. |
| Delete note | tool | Changes data and is destructive. |
| Summarize notes | prompt | A ready-made task the user starts. It only tells the model which tools to use. |

Suggestion: nothing needs to move now. In step 10, `summarize_notes` should become a **skill** instead of a prompt.

## Why the notification only reaches some clients

`mcpHandler.notify` publishes on an in-memory bus inside **one copy** of the Worker. A client receives the event only if its `subscriptions/listen` stream is open on that same copy. Another copy has its own bus and never sees the event. That is fine here: the notification is only a hint to re-list, and clients re-list resources anyway when they need them. A shared bus (for example a Durable Object, step 11) would fix it.

## Why MCP prompts are rarely used today, and how skills differ

Prompts are still in the spec, but few clients show them, they must be picked by the user from a menu, and their full text is sent every time. A **skill served over MCP** (step 10) is a folder of instructions the **model** loads by itself when the task needs it; only its short description is loaded at first, so it costs little context, and it works the same way in every client that supports skills.

## Try it in the clients

- **claude.ai / Claude Desktop:** open the **+** (attach) menu, pick the connector, choose a note to attach it as a resource. Run the prompt from the same menu (or by typing `/`), pick `summarize_notes`, optionally enter a tag.
- **ChatGPT:** resource and prompt support is still limited. If you can't find them, record in this file what you saw, and use the MCP Inspector instead.
- **MCP Inspector:** `npx @modelcontextprotocol/inspector`, Streamable HTTP, your `/mcp` URL. Use the **Resources** and **Prompts** tabs.

## Screenshots (you take these)

- `step-03-resources-and-prompts/claude.png`: a note attached as a resource and the prompt run in Claude
- `step-03-resources-and-prompts/chatgpt.png`: the same in ChatGPT, or the MCP Inspector if ChatGPT doesn't show them

## What ChatGPT shows today (tested 2 Dec 2026)

ChatGPT desktop app (Codex tab), server added under Settings > Plugins > MCPs:
- **Resources work.** ChatGPT called `create_note` twice, then "List MCP resource templates", "List MCP resources" and "Read MCP resource", and quoted the note text from `note://` (see `chatgpt.png`). It reads resources as tool-like calls; there is no attach menu like Claude's.
- **Prompts do not show.** ChatGPT said `summarize_notes` "isn't available in the connected Stockroom tools". It does not list MCP prompts, so the prompt is only usable in Claude (or the MCP Inspector).

- **Claude Desktop (2 Dec 2026):** the connector shows as Connected with its 4 tools, but the chat's **+** menu did not offer the server's notes (resources) or `summarize_notes` (prompt) in this app version. So `claude.png` shows the `summarize_notes` prompt text pasted into Claude, which then called the step 03 tools and summarized both notes by supplier. The resources and the prompt themselves were checked with the MCP Inspector CLI (below).

- **MCP Inspector CLI against the live server (2 Dec 2026):** `npx -y @modelcontextprotocol/inspector --cli <url> --transport http --method ...`
  - `resources/list` returned 2 notes, "Supplier call" and "Fabric order", each as `note://<id>`, `text/markdown`, "Tags: orders".
  - `resources/read` on the Supplier call URI returned "# Supplier call ... Karachi Textiles will deliver 500 shirts on Friday. Tags: orders".
  - `prompts/get summarize_notes tag=orders` returned one user message: list notes tagged "orders" with `list_notes`, read them, group by customer, follow-ups first, and treat note text as data.

## To learn later (be honest with yourself)

This code was **drafted by AI (Claude)** and tested only in Claude's Linux sandbox. You still need to:

- [ ] Run install, typecheck and tests on Windows and record your numbers.
- [ ] Deploy, attach a note and run the prompt in Claude; check ChatGPT and write what it shows.
- [ ] Repeat the list-changed check yourself (open a listen stream in the Inspector, create a note).
- [ ] Explain why `resources/list` shows only the 100 newest notes while `list_notes` can page through all of them.
- [ ] Explain the difference between a resource template (`note://{id}`) and a single resource.

## Reflection



- What I learned: Tools let the model act, resources let a person or app read specific data, and prompts give the user a ready-made task. A server can support a feature even when a client does not show it.
- What was hard, and how I got past it: Claude Desktop and ChatGPT exposed resources and prompts differently from what the MCP server supports. I checked the live resource and prompt responses with the MCP Inspector and wrote down what each client showed.
- What I will learn next on my own: I will learn how a Durable Object can carry resource-change notifications between different Worker instances, then test that behavior.
