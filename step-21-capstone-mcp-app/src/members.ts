import { getAuth } from "./auth";
import type { TenantContext } from "./tenant";

/**
 * Companies and members, stored by Better Auth's organization plugin in D1.
 *
 * The plugin's own endpoints expect a signed-in BROWSER session (a cookie),
 * but an MCP tool call carries the connector's OAuth token instead. So these
 * tools write through Better Auth's database adapter, inside the tenant
 * context: the company is always tenant.orgId, and the caller's admin role is
 * checked here (identity.ts read it fresh from D1 for this request).
 */

/** A refusal the model can explain to the user. */
export class MemberError extends Error {}

export interface MyCompany {
  id: string;
  name: string;
  role: string;
  current: boolean;
}

export async function listMyCompanies(env: Env, tenant: TenantContext): Promise<MyCompany[]> {
  const { results } = await env.AUTH_DB.prepare(
    `SELECT o."id" AS id, o."name" AS name, m."role" AS role
       FROM "member" m JOIN "organization" o ON o."id" = m."organizationId"
      WHERE m."userId" = ?
      ORDER BY o."name"
      LIMIT 50`,
  )
    .bind(tenant.userId)
    .all<{ id: string; name: string; role: string }>();
  return results.map((c) => ({ ...c, current: c.id === tenant.orgId }));
}

function requireAdmin(tenant: TenantContext, action: string) {
  if (tenant.role !== "admin") {
    throw new MemberError(`403 Forbidden: only company admins can ${action}. Ask an admin of your company.`);
  }
}

const INVITE_DAYS = 2;

export interface Invitation {
  invitation_id: string;
  email: string;
  role: "admin" | "member";
  expires_at: string;
  accept_url: string;
}

export async function inviteMember(
  env: Env,
  tenant: TenantContext,
  email: string,
  role: "admin" | "member",
): Promise<Invitation> {
  requireAdmin(tenant, "invite members");
  const normalized = email.trim().toLowerCase();

  const already = await env.AUTH_DB.prepare(
    `SELECT 1 FROM "member" m JOIN "user" u ON u."id" = m."userId"
      WHERE m."organizationId" = ? AND lower(u."email") = ?`,
  )
    .bind(tenant.orgId, normalized)
    .first();
  if (already) throw new MemberError(`${normalized} is already a member of this company.`);

  const auth = await getAuth(env);
  const ctx = await auth.$context;
  const expiresAt = new Date(Date.now() + INVITE_DAYS * 24 * 60 * 60 * 1000);
  // The adapter writes the same row the plugin's own invite endpoint would.
  const created = await ctx.adapter.create<Record<string, unknown>, { id: string }>({
    model: "invitation",
    data: {
      organizationId: tenant.orgId,
      email: normalized,
      role,
      status: "pending",
      expiresAt,
      createdAt: new Date(),
      inviterId: tenant.userId,
    },
  });
  return {
    invitation_id: created.id,
    email: normalized,
    role,
    expires_at: expiresAt.toISOString(),
    accept_url: `${env.BETTER_AUTH_URL}/accept-invitation?id=${encodeURIComponent(created.id)}`,
  };
}

export interface RemovalPreview {
  email: string;
  role: string;
  removed: boolean;
}

/**
 * Removes a member from the CURRENT company. Called with confirm=false it only
 * says who would be removed. Step 16: the remove_member tool calls it with
 * true only after the sealed confirmation (src/security/confirm-tool.ts). The removed person's very next request is refused,
 * because identity.ts re-checks membership on every request.
 */
export async function removeMember(
  env: Env,
  tenant: TenantContext,
  email: string,
  confirm: boolean,
): Promise<RemovalPreview> {
  requireAdmin(tenant, "remove members");
  const normalized = email.trim().toLowerCase();
  const target = await env.AUTH_DB.prepare(
    `SELECT m."id" AS id, m."userId" AS userId, m."role" AS role
       FROM "member" m JOIN "user" u ON u."id" = m."userId"
      WHERE m."organizationId" = ? AND lower(u."email") = ?`,
  )
    .bind(tenant.orgId, normalized)
    .first<{ id: string; userId: string; role: string }>();
  // Same message whether the person doesn't exist or is in another company.
  if (!target) throw new MemberError(`No member with the email ${normalized} in this company.`);
  if (target.userId === tenant.userId) {
    throw new MemberError("You can't remove yourself. Ask another admin of this company to do it.");
  }
  if (!confirm) return { email: normalized, role: target.role, removed: false };

  const auth = await getAuth(env);
  const ctx = await auth.$context;
  await ctx.adapter.delete({ model: "member", where: [{ field: "id", value: target.id }] });
  return { email: normalized, role: target.role, removed: true };
}
