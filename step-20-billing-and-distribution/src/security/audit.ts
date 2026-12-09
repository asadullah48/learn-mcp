/**
 * Step 16: an audit line for every tool call.
 *
 * Who called which tool, when, how long it took and how it ended. Written as
 * one JSON line to the Worker's logs (Workers Logs keeps and searches them;
 * step 17 adds traces). It never contains the tool's ARGUMENTS or RESULT,
 * because those can hold personal data (emails, customer names) and
 * confirmation tokens. The ids are the company and user ids, not names.
 *
 * Outcomes: "ok", "error" (isError result), "input_required" (asked the user
 * to confirm), "refused" (a confirmation was refused) and "threw" (an
 * unexpected exception, re-thrown after logging).
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { errorTypeOf } from "../observability";
import type { TenantContext } from "../tenant";

export interface AuditLine {
  type: "audit";
  at: string;
  org: string;
  user: string;
  role: string;
  request: string;
  tool: string;
  outcome: "ok" | "error" | "input_required" | "refused" | "threw";
  ms: number;
  errorType?: string;
}

function outcomeOf(result: unknown): AuditLine["outcome"] {
  const r = result as { isError?: boolean; resultType?: string; inputRequests?: unknown; structuredContent?: { refused?: unknown } } | undefined;
  if (r?.inputRequests !== undefined || r?.resultType === "input_required") return "input_required";
  if (r?.isError && r.structuredContent?.refused !== undefined) return "refused";
  if (r?.isError) return "error";
  return "ok";
}

/**
 * Wraps every tool registered on this server AFTER this call. Like the
 * scope check, it is set up once, before any tool is registered.
 */
export function auditEveryTool(server: McpServer, tenant: TenantContext): void {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  (server as { registerTool: unknown }).registerTool = (name: string, config: unknown, cb: (...a: unknown[]) => unknown) =>
    register(name, config, async (...args: unknown[]) => {
      const started = Date.now();
      const line = (outcome: AuditLine["outcome"], errorType?: string): AuditLine => ({
        type: "audit",
        at: new Date(started).toISOString(),
        org: tenant.orgId,
        user: tenant.userId,
        role: tenant.role,
        request: tenant.requestId,
        tool: name,
        outcome,
        ms: Date.now() - started,
        ...(errorType ? { errorType } : {}),
      });
      try {
        const result = await cb(...args);
        console.log(JSON.stringify(line(outcomeOf(result))));
        return result;
      } catch (err) {
        console.log(JSON.stringify(line("threw", errorTypeOf(err))));
        throw err;
      }
    });
}
