import { exports } from "cloudflare:workers";

// A tiny helper that speaks MCP 2026-07-28 to our Worker, so tests can call
// tools without a full client library. Every request carries the protocol
// version and client info in _meta, because the spec has no handshake.
export const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
};

export const TEST_ORIGIN = "https://test.example.com";

let nextId = 1;

// From step 4, /mcp needs a token. Test files that are not about auth call
// useDefaultHeaders(bearer(token)) once, and every request then carries it.
let defaultHeaders: Record<string, string> = {};
export function useDefaultHeaders(headers: Record<string, string>): void {
  defaultHeaders = headers;
}

export async function mcp(
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  // `any` on purpose: tests read whatever JSON-RPC shape the server returns.
  const extra: Record<string, string> = { "Mcp-Method": method };
  if (typeof params.name === "string") extra["Mcp-Name"] = params.name;
  if (typeof params.uri === "string") extra["Mcp-Name"] = params.uri;
  if (typeof params.taskId === "string") extra["Mcp-Name"] = params.taskId; // step 14: tasks/get, tasks/update, tasks/cancel
  // In tests the request never leaves the runtime, so it has no real Host header.
  // The handler only checks Host for localhost and workers.dev names, so we use
  // a neutral test hostname here.
  const res = await exports.default.fetch(`${TEST_ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      ...extra,
      ...defaultHeaders,
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      // A test may add its own _meta keys (step 14: the Tasks capability).
      params: { ...params, _meta: { ...META, ...((params._meta as Record<string, unknown>) ?? {}) } },
    }),
  });
  const text = await res.text();
  // Responses are plain JSON, or SSE when the server streams; take the last data line.
  const json = text.trimStart().startsWith("{")
    ? JSON.parse(text)
    : JSON.parse(text.split("\n").filter((l) => l.startsWith("data:")).pop()!.slice(5));
  return { status: res.status, body: json };
}

export function callTool(name: string, args: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return mcp("tools/call", { name, arguments: args }, headers);
}

/**
 * Step 16: calls a destructive tool the way a client WITHOUT elicitation
 * does (the two-call fallback): the first call returns a confirmationToken
 * and the word to type; the second sends both back. If the first call fails
 * (for example a 403 or "no member"), that response is returned as is.
 */
export async function confirmedCall(name: string, args: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const first = await callTool(name, args, headers);
  const sc = first.body.result?.structuredContent;
  if (!sc?.confirmationRequired) return first;
  return callTool(name, { ...args, confirmationToken: sc.confirmationToken, confirmWord: sc.confirmWord }, headers);
}
