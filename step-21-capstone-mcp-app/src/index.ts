/**
 * Worker entry point. It only loads the real app (worker.ts) and hands it
 * each request.
 *
 * Why the extra file: when Wrangler bundles the app, Better Auth's OAuth
 * plugin loads one of its own files lazily, and the bundler then starts the
 * MCP SDK before zod is ready ("ZodLazy is not a constructor" at startup).
 * Loading the whole app with import() makes the bundler start every module
 * in the right order. The import runs once per Worker copy, not per request.
 */
// Workflow classes must be exported from the main module.
export { PurchaseOrderWorkflow } from "./po-workflow";

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { default: app } = await import("./worker");
    return app.fetch(request, env, ctx);
  },
  // The stock count queue and its dead-letter queue.
  async queue(batch, env): Promise<void> {
    const { default: app } = await import("./worker");
    return app.queue(batch, env);
  },
} satisfies ExportedHandler<Env>;
