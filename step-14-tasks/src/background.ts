import { lookupRoute } from "./db";
import { createTenantContext, type TenantContext, type TenantEnvelope } from "./tenant";

/**
 * Helpers for work that runs AFTER the request that started it: queue
 * consumers (step 12) and Workflows (step 13). Such work has no token to
 * check, only the tenant envelope it was given, so it validates the envelope's
 * shape here and re-reads the user's role itself (currentRole) before acting.
 */

export const ID = /^[A-Za-z0-9_-]{1,64}$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** True when the envelope has the right shape (it says nothing about rights). */
export function isEnvelope(e: unknown): e is TenantEnvelope {
  const v = e as TenantEnvelope;
  return Boolean(v && ID.test(v.orgId) && ID.test(v.userId) && typeof v.requestId === "string" && v.requestId.length <= 100);
}

/** A tenant context for background work, from the envelope plus the role read NOW. */
export function backgroundTenant(env: Env, envelope: TenantEnvelope, role: "admin" | "member"): TenantContext {
  return createTenantContext({ orgId: envelope.orgId, userId: envelope.userId, role }, envelope.requestId, (orgId) => lookupRoute(env, orgId));
}
