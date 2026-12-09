import { tenantObjectName, type TenantContext } from "./tenant";

/**
 * The ONLY way the server reaches a UserState object: by a name built from
 * the verified company and user (org:<orgId>:user:<userId>). No tool takes an
 * object name or id as input, so no one can reach another user's drafts or
 * spend another user's rate limit.
 */
export function userState(env: Env, tenant: Pick<TenantContext, "orgId" | "userId">) {
  return env.USER_STATE.getByName(tenantObjectName(tenant));
}
