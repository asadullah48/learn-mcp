/**
 * Step 17: structured logs and custom spans.
 *
 * Every log line is single-line JSON written to console.log/console.error so
 * Workers Logs indexes its fields automatically (`type`, `span`, `request`,
 * `org`, `ms`, `ok`, `errorType`). Never log SQL strings, tool arguments, tool
 * results, emails, customer names, secrets, tokens, or query strings.
 */

export interface SpanContext {
  requestId: string;
  orgId?: string;
}

export interface SpanLine {
  type: "span";
  at: string;
  span: string;
  request: string;
  org?: string;
  ok: boolean;
  ms: number;
  errorType?: string;
  meta?: Record<string, string | number | boolean>;
}

export interface HttpLine {
  type: "http";
  at: string;
  request: string;
  method: string;
  path: string;
  status: number;
  ms: number;
}

/** Stable, safe error class name — never leaks message contents or secrets. */
export function errorTypeOf(err: unknown): string {
  if (err instanceof Error && err.constructor?.name) return err.constructor.name;
  return "Error";
}

/** Emits a structured custom span around an external dependency (DB, Queue, AI, DO, Webhook). */
export async function withSpan<T>(
  span: string,
  ctx: SpanContext,
  fn: () => Promise<T>,
  meta?: Record<string, string | number | boolean>,
): Promise<T> {
  const started = Date.now();
  const build = (ok: boolean, errorType?: string): SpanLine => ({
    type: "span",
    at: new Date(started).toISOString(),
    span,
    request: ctx.requestId,
    ...(ctx.orgId ? { org: ctx.orgId } : {}),
    ok,
    ms: Date.now() - started,
    ...(errorType ? { errorType } : {}),
    ...(meta && Object.keys(meta).length > 0 ? { meta } : {}),
  });
  try {
    const result = await fn();
    console.log(JSON.stringify(build(true)));
    return result;
  } catch (err) {
    console.error(JSON.stringify(build(false, errorTypeOf(err))));
    throw err;
  }
}

/** Logs an HTTP request summary without query strings, headers, or bodies. */
export function logHttp(requestId: string, method: string, path: string, status: number, ms: number): void {
  const line: HttpLine = {
    type: "http",
    at: new Date().toISOString(),
    request: requestId,
    method,
    path,
    status,
    ms,
  };
  console.log(JSON.stringify(line));
}
