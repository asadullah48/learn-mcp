/**
 * Evals for Stockroom Inventory (step 21), in two parts.
 *
 * Part 1, tool choice: reads the real tool list from the deployed server
 * (tools/list), gives all 27 prompts in evals/prompts.json to Claude through
 * the Messages API WITHOUT running any tool, and checks the tool Claude picks
 * and its key arguments. Safe: nothing is written.
 *
 * Part 2, MCP connector: sends the READ-ONLY prompts to Claude with the
 * deployed server attached through the Claude API's MCP connector, so Claude
 * really calls the tools over HTTPS with a real OAuth token. Write prompts
 * are never sent here (they would change real data); they are checked in
 * Part 1 and in the manual passes in Claude and ChatGPT.
 *
 * Usage:
 *   npm run evals -- --offline   checks every prompt names a real tool and widget (no API calls)
 *   npm run evals                both parts (needs ANTHROPIC_API_KEY, EVAL_MCP_URL, EVAL_MCP_TOKEN in .dev.vars)
 *
 * Results go to evals/results.md and evals/results.json. Never commit .dev.vars.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const PROMPTS = resolve(ROOT, "evals/prompts.json");
const EXPECTED_COUNT = 27;
const OFFLINE = process.argv.includes("--offline");
const MODEL = process.env.ANTHROPIC_MODEL || "claude-opus-5-5";
const API_KEY = process.env.ANTHROPIC_API_KEY || "";
const MCP_URL = process.env.EVAL_MCP_URL || "";
const MCP_TOKEN = process.env.EVAL_MCP_TOKEN || "";
const SYSTEM =
  "You are the Stockroom Inventory assistant for a small distributor. If one of the tools fits the request, call the single best tool with clean arguments. " +
  "If the request has nothing to do with the company's stock, suppliers, purchase orders or company settings, answer directly without a tool.";

/** The tools and widget URIs registered in the source, for the offline check. */
function sourceSurface() {
  const server = readFileSync(resolve(ROOT, "src/server.ts"), "utf8");
  const tools = new Set([...server.matchAll(/(?:registerAppTool\(\s*server,\s*|server\.registerTool\(\s*)"([a-z0-9_]+)"/g)].map((m) => m[1]));
  // approve_/reject_purchase_order are registered in a loop with a template name.
  if (server.includes("`${decision}_purchase_order`")) ["approve_purchase_order", "reject_purchase_order"].forEach((t) => tools.add(t));
  const widgets = readFileSync(resolve(ROOT, "src/widgets.ts"), "utf8");
  const uris = new Set([...widgets.matchAll(/"(ui:\/\/stockroom-inventory\/[^"]+)"/g)].map((m) => m[1]));
  return { tools, uris };
}

function argsMatch(expected, actual) {
  for (const [k, v] of Object.entries(expected ?? {})) {
    const got = actual?.[k];
    if (got === undefined) return false;
    if (typeof v === "string" ? !String(got).toLowerCase().includes(v.toLowerCase()) : got !== v) return false;
  }
  return true;
}

async function toolsList() {
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${MCP_TOKEN}`,
      "MCP-Protocol-Version": "2026-07-28",
      // 2026-07-28 has no handshake: the method goes in a header and the
      // protocol version and client info go in _meta on every request.
      "Mcp-Method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "stockroom-evals", version: "1.0.0" },
        },
      },
    }),
  });
  if (!res.ok) throw new Error(`tools/list HTTP ${res.status}`);
  const text = await res.text();
  const json = text.trimStart().startsWith("{") ? JSON.parse(text) : JSON.parse(text.split("\n").filter((l) => l.startsWith("data:")).pop().slice(5));
  return json.result.tools;
}

/** One Messages API call. Refusal fallback is on, as recommended for this model. */
async function messages(body, extraBetas = []) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": API_KEY,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": ["server-side-fallback-2026-07-01", ...extraBetas].join(","),
    },
    body: JSON.stringify({ model: MODEL, max_tokens: 4000, output_config: { effort: "low" }, fallbacks: "default", system: SYSTEM, ...body }),
  });
  if (!res.ok) throw new Error(`Messages API HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  if (data.stop_reason === "refusal") throw new Error(`refused (${data.stop_details?.category ?? "no category"})`);
  return data;
}

/** Part 1: which tool would Claude pick? The tool is never run. */
async function choose(tools, prompt) {
  const data = await messages({
    tools: tools.map((t) => ({ name: t.name, description: t.description ?? t.title ?? t.name, input_schema: t.inputSchema ?? { type: "object", properties: {} } })),
    tool_choice: { type: "auto" },
    messages: [{ role: "user", content: prompt }],
  });
  const use = data.content.find((c) => c.type === "tool_use");
  return { tool: use?.name ?? null, input: use?.input ?? null };
}

/** Part 2: Claude calls the deployed server itself through the MCP connector. */
async function connector(prompt) {
  const data = await messages(
    {
      mcp_servers: [{ type: "url", url: MCP_URL, name: "stockroom", authorization_token: MCP_TOKEN }],
      tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom" }],
      messages: [{ role: "user", content: prompt }],
    },
    ["mcp-client-2025-11-20"],
  );
  const calls = data.content.filter((c) => c.type === "mcp_tool_use").map((c) => c.name);
  const results = data.content.filter((c) => c.type === "mcp_tool_result");
  const errors = results.filter((r) => r.is_error).length;
  return { calls, errors };
}

function report(summary) {
  const short = (u) => (u ? u.replace("ui://stockroom-inventory/", "") : "-");
  const md = [
    "# Stockroom Inventory eval results",
    "",
    `- Run at: ${summary.at}`,
    `- Mode: \`${summary.mode}\``,
    `- Model: \`${summary.model}\``,
    `- Part 1, tool choice: **${summary.choicePassed}/${summary.total}**`,
    `- Part 2, MCP connector (read-only prompts): **${summary.connectorPassed}/${summary.connectorTotal}**`,
    "",
    "| ID | Prompt | Expected | Got | Args | Widget | Choice | Connector |",
    "|---|---|---|---|---|---|---|---|",
    ...summary.rows.map(
      (r) =>
        `| ${r.id} | ${r.prompt.split("\n")[0].slice(0, 60)} | \`${r.expected ?? "none"}\` | \`${r.got ?? "none"}\` | ${r.argsOk ? "ok" : "no"} | ${short(r.widget)} | ${r.pass ? "PASS" : "FAIL"} | ${r.connector} |`,
    ),
    "",
    "The manual passes in Claude and ChatGPT (widgets, confirmations, write prompts) are recorded in NOTES.md.",
    "",
  ];
  writeFileSync(resolve(ROOT, "evals/results.md"), md.join("\n"));
  writeFileSync(resolve(ROOT, "evals/results.json"), JSON.stringify(summary, null, 2));
}

const { prompts } = JSON.parse(readFileSync(PROMPTS, "utf8"));
if (prompts.length !== EXPECTED_COUNT) throw new Error(`Expected ${EXPECTED_COUNT} prompts, found ${prompts.length}`);
const { tools: known, uris } = sourceSurface();
for (const p of prompts) {
  for (const t of p.acceptedTools) if (t !== null && !known.has(t)) throw new Error(`${p.id} names an unknown tool: ${t}`);
  if (p.expectedWidget && !uris.has(p.expectedWidget)) throw new Error(`${p.id} names an unknown widget: ${p.expectedWidget}`);
}

if (OFFLINE || !API_KEY) {
  console.log(
    OFFLINE
      ? `Offline check passed: ${prompts.length} prompts name real tools (${known.size} registered) and widgets (${uris.size}).`
      : "ANTHROPIC_API_KEY is not set, so only the offline check ran. This is NOT an eval result.",
  );
  process.exit(0);
}
if (!MCP_URL || !MCP_TOKEN) throw new Error("Set EVAL_MCP_URL and EVAL_MCP_TOKEN in .dev.vars next to ANTHROPIC_API_KEY.");

const tools = await toolsList();
const rows = [];
let choicePassed = 0;
for (const p of prompts) {
  let got = { tool: "(error)", input: null };
  try {
    got = await choose(tools, p.prompt);
  } catch (err) {
    console.error(`${p.id}: ${err.message}`);
  }
  const toolOk = p.acceptedTools.includes(got.tool);
  // Arguments are checked only when Claude picked the main expected tool.
  const argsOk = got.tool !== p.expectedTool || argsMatch(p.expectedArgs, got.input);
  const pass = toolOk && argsOk;
  if (pass) choicePassed++;
  rows.push({ id: p.id, prompt: p.prompt, expected: p.expectedTool, got: got.tool, argsOk, widget: p.expectedWidget, pass, connector: p.readOnly ? "-" : "not sent (write)" });
  console.log(`${pass ? "PASS" : "FAIL"} ${p.id}: expected ${p.expectedTool ?? "none"}, got ${got.tool ?? "none"}`);
}

let connectorPassed = 0;
const readOnly = prompts.filter((p) => p.readOnly);
for (const p of readOnly) {
  const row = rows.find((r) => r.id === p.id);
  try {
    const res = await connector(p.prompt);
    const ok = p.expectedTool === null ? res.calls.length === 0 : res.calls.some((c) => p.acceptedTools.includes(c)) && res.errors === 0;
    if (ok) connectorPassed++;
    row.connector = `${ok ? "PASS" : "FAIL"} (${res.calls.join(", ") || "no call"}${res.errors ? `, ${res.errors} errors` : ""})`;
  } catch (err) {
    row.connector = `FAIL (${err.message.slice(0, 60)})`;
  }
  console.log(`CONNECTOR ${row.connector} ${p.id}`);
}

report({ at: new Date().toISOString(), mode: "live", model: MODEL, total: prompts.length, choicePassed, connectorTotal: readOnly.length, connectorPassed, rows });
console.log(`\nTool choice ${choicePassed}/${prompts.length}, MCP connector ${connectorPassed}/${readOnly.length}. See evals/results.md.`);
