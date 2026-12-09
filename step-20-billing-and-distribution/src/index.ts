/**
 * Worker entry point. It only loads the real app (worker.ts) and hands it
 * each request.
 *
 * Why the extra file: when Wrangler bundles this step, Better Auth's OAuth
 * plugin loads one of its own files lazily, and the bundler then starts the
 * MCP SDK before zod is ready ("ZodLazy is not a constructor" at startup).
 * Loading the whole app with import() makes the bundler start every module
 * in the right order. The import runs once per Worker copy, not per request.
 */
// Step 11: Durable Object classes must be exported from the main module.
export { UserState } from "./user-state";
// Step 13: Workflow classes must be exported from the main module too.
export { SalesReportWorkflow } from "./report-workflow";
// Step 15: one CompanyEvents object per company (webhook subscriptions).
export { CompanyEvents } from "./company-events";
// Step 20: one CompanyBilling object per company (atomic monthly quota metering).
export { CompanyBilling } from "./company-billing";

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { default: app } = await import("./worker");
    return app.fetch(request, env, ctx);
  },
  // Step 12: the queue consumers (order imports and their dead-letter queue);
  // step 15 adds the events queue.
  async queue(batch, env): Promise<void> {
    const { default: app } = await import("./worker");
    return app.queue(batch, env);
  },
} satisfies ExportedHandler<Env>;
