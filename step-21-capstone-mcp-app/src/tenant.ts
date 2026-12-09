import type { Identity } from "./identity";

/**
 * Step 7: the tenant context. ONE object per request, built in worker.ts from
 * the verified token (identity.ts re-checks membership and role in D1 on every
 * request), then handed to every tool. Nothing else decides which company a
 * call is for: no tool, resource or prompt accepts a company or user id.
 *
 * Membership decides WHICH company's data a call may touch. The role decides
 * WHAT the call may do there: "admin" is a company MANAGER (approves purchase
 * orders, changes products and settings), "member" is STAFF (counts, receives
 * and records stock, drafts purchase orders).
 *
 * Every company lives in the shared database under row-level security. The
 * enterprise tier (a dedicated database per company) is an extra this client
 * does not need, so there is no tenant router (see NOTES.md).
 */

export interface TenantContext {
  readonly orgId: string;
  readonly userId: string;
  readonly role: "admin" | "member";
  /** One id per request, carried into logs and every TenantEnvelope. */
  readonly requestId: string;
}

export function createTenantContext(identity: Identity, requestId: string): TenantContext {
  return Object.freeze({ orgId: identity.orgId, userId: identity.userId, role: identity.role, requestId });
}

/** Only letters, digits, _ and - in a key part, so a part can't fake a ":" boundary. */
const KEY_PART = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * A KV key (or cache key, or log field) for this company:
 *   tenantKey(ctx, "settings")  ->  "org:<orgId>:settings"
 * The company always comes first and always from the verified context, so one
 * company's key can never name another company's entry.
 */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part");
  for (const p of [ctx.orgId, ...parts]) {
    if (!KEY_PART.test(p)) throw new Error(`tenantKey part not allowed: ${JSON.stringify(p)}`);
  }
  return ["org", ctx.orgId, ...parts].join(":");
}

/**
 * A Durable Object name (step 11 on). Per user by default:
 *   "org:<orgId>:user:<userId>"; or company-wide: "org:<orgId>".
 */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">, scope: "user" | "company" = "user"): string {
  if (scope === "user") return tenantKey(ctx, "user", ctx.userId);
  if (!KEY_PART.test(ctx.orgId)) throw new Error(`tenantObjectName: company id not allowed: ${JSON.stringify(ctx.orgId)}`);
  return `org:${ctx.orgId}`;
}

/**
 * What every queue message, Workflow run carries (Queues and
 * Workflows). The handler re-checks the user's membership and role before it acts.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export function tenantEnvelope(ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}
