import type { Identity } from "./identity";

/**
 * Step 7: the tenant context. ONE object per request, built in worker.ts from
 * the verified token (identity.ts re-checks membership and role in D1 on every
 * request), then handed to every tool. Nothing else decides which company a
 * call is for: no tool, resource or prompt accepts a company or user id.
 *
 * Membership decides WHICH company's data a call may touch. The role decides
 * WHAT the call may do there. The tier decides WHERE that company's data lives
 * (the shared database, or its own dedicated database).
 */

export type Tier = "shared" | "dedicated";

/** Where a company's data lives: the tier and the Hyperdrive binding to use. */
export interface TenantRoute {
  tier: Tier;
  /** A Worker binding NAME such as "HYPERDRIVE", never a connection string. */
  binding: string;
}

export interface TenantContext {
  readonly orgId: string;
  readonly userId: string;
  readonly role: "admin" | "member";
  /** One id per request, carried into logs and every TenantEnvelope. */
  readonly requestId: string;
  /**
   * The company's tier and database. Looked up at most ONCE per request, the
   * first time a tool needs the database, so requests that never touch the
   * database (tools/list, the admin tool) don't pay for the lookup.
   */
  route(): Promise<TenantRoute>;
}

export function createTenantContext(
  identity: Identity,
  requestId: string,
  lookupRoute: (orgId: string) => Promise<TenantRoute>,
): TenantContext {
  let cached: Promise<TenantRoute> | undefined;
  return Object.freeze({
    orgId: identity.orgId,
    userId: identity.userId,
    role: identity.role,
    requestId,
    route() {
      // Remember the answer for this request only. On failure, forget it, so
      // a later tool call in the same request can try again.
      cached ??= lookupRoute(identity.orgId).catch((err: unknown) => {
        cached = undefined;
        throw err;
      });
      return cached;
    },
  });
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
 * What every queue message, Workflow run, task and event carries (steps 12 to
 * 15). The handler re-checks the user's membership and role before it acts.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export function tenantEnvelope(ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}
