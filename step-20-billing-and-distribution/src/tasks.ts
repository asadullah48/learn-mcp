import { acceptedContent, inputResponse, ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { answerConfirmation, cancelRun, CONFIRM_KEY, listReports, taskView, type ReportRow } from "./reports";
import type { TenantContext } from "./tenant";

/**
 * Step 14: the MCP Tasks extension (io.modelcontextprotocol/tasks), served
 * by hand on top of the step 13 Workflow.
 *
 *   tools/call generate_sales_report   returns { resultType: "task", taskId }
 *                                      when the client says it supports Tasks
 *   tasks/get     { taskId }           working, input_required, completed
 *                                      (with the report), failed or cancelled
 *   tasks/update  { taskId, inputResponses }   the user's answer to the
 *                                      confirmation form
 *   tasks/cancel  { taskId }           terminates the Workflow run
 *
 * A task id IS a Workflow instance id (the run id). Every method first looks
 * the run up in the caller's company (org_id = $1, under row-level security),
 * so another company's task id gets the same "not found" as a made-up one.
 * Nothing is kept in the Worker's memory: any copy of the Worker can answer.
 */

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";
const CLIENT_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";

/** True when this tools/call request says the client supports Tasks (2026-07-28: capabilities ride in _meta). */
export function clientSupportsTasks(envelope: unknown): boolean {
  const caps = (envelope as Record<string, unknown> | undefined)?.[CLIENT_CAPABILITIES_META_KEY] as { extensions?: Record<string, unknown> } | undefined;
  return Boolean(caps?.extensions && TASKS_EXTENSION_ID in caps.extensions);
}

const TaskId = z.uuid();

/** The run for this task id, in the caller's company only. */
async function ownRun(env: Env, tenant: TenantContext, taskId: string): Promise<ReportRow> {
  if (!TaskId.safeParse(taskId).success) throw notFound();
  const [row] = await listReports(env, tenant, taskId);
  if (!row) throw notFound();
  return row;
}

function notFound(): ProtocolError {
  // The same answer for a made-up id and another company's id: no leak.
  return new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found. Task ids are only valid for the company and account that started them.");
}

/** The confirmation form's content: one checkbox. */
const Confirm = z.object({ confirm: z.boolean() });

export function registerTasks(server: McpServer, env: Env, tenant: TenantContext): void {
  const low = server.server;

  low.setRequestHandler("tasks/get", { params: z.object({ taskId: z.string().max(100) }) }, async ({ taskId }) => {
    const row = await ownRun(env, tenant, taskId);
    return await taskView(env, row);
  });

  // tasks/update carries `inputResponses`. In the 2026-07-28 SDK that field
  // is a multi-round-trip field: the SDK lifts it out of params into
  // ctx.mcpReq.inputResponses, so we read it from there.
  low.setRequestHandler("tasks/update", { params: z.object({ taskId: z.string().max(100) }) }, async ({ taskId }, ctx) => {
    const row = await ownRun(env, tenant, taskId);
    if (row.status !== "awaiting_confirmation") {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `This task is not waiting for input (it is ${row.status}).`);
    }
    // Only the person who started the task may answer for it. (They are a
    // current member: the request's tenant context checked that just now.)
    if (row.started_by !== tenant.userId) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Only the person who started this report can answer its question.");
    }
    const view = inputResponse(ctx.mcpReq.inputResponses, CONFIRM_KEY);
    if (view.kind !== "elicit") {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `inputResponses must answer "${CONFIRM_KEY}" with an elicitation result.`);
    }
    // Yes only when the user accepted AND ticked the box; anything else is no.
    const accept = acceptedContent(ctx.mcpReq.inputResponses, CONFIRM_KEY, Confirm)?.confirm === true;
    await answerConfirmation(env, tenant, row, accept);
    return {};
  });

  low.setRequestHandler("tasks/cancel", { params: z.object({ taskId: z.string().max(100) }) }, async ({ taskId }) => {
    const row = await ownRun(env, tenant, taskId);
    if (row.started_by !== tenant.userId && tenant.role !== "admin") {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Only the person who started this report, or a company admin, can cancel it.");
    }
    const result = await cancelRun(env, tenant, row);
    if (!result.ok) throw new ProtocolError(ProtocolErrorCode.InvalidParams, result.message);
    return {};
  });

  low.registerCapabilities({ extensions: { [TASKS_EXTENSION_ID]: {} } });
}
