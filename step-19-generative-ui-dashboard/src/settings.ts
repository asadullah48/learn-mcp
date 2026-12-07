import type { Client } from "pg";
import { forTenant } from "./db";
import { tenantKey, type TenantContext } from "./tenant";

/**
 * Per-company settings. The source of truth is the company_settings table in
 * the company's own database (shared or dedicated, chosen by the router), under
 * row-level security. Workers KV caches the answer under
 * tenantKey(ctx, "settings") = "org:<orgId>:settings", and an update deletes
 * that key, so the next read fetches fresh values.
 */

export interface CompanySettings {
  currency: string;
  fiscal_year_start: number;
  sales_threshold: number;
}

export const DEFAULT_SETTINGS: CompanySettings = { currency: "PKR", fiscal_year_start: 7, sales_threshold: 0 };

/** Five minutes: settings change rarely, and an update clears the key anyway. */
const CACHE_TTL_SECONDS = 300;

async function readFromDb(db: Client, orgId: string): Promise<CompanySettings> {
  const { rows } = await db.query<CompanySettings>(
    `select currency, fiscal_year_start::int as fiscal_year_start, sales_threshold::float8 as sales_threshold
       from company_settings where org_id = $1`,
    [orgId],
  );
  return rows[0] ?? DEFAULT_SETTINGS;
}

export async function getSettings(
  env: Env,
  tenant: TenantContext,
): Promise<{ settings: CompanySettings; cached: boolean }> {
  const key = tenantKey(tenant, "settings");
  const hit = await env.SETTINGS_KV.get<CompanySettings>(key, "json");
  if (hit) return { settings: hit, cached: true };
  const settings = await forTenant(env, tenant, (db) => readFromDb(db, tenant.orgId));
  await env.SETTINGS_KV.put(key, JSON.stringify(settings), { expirationTtl: CACHE_TTL_SECONDS });
  return { settings, cached: false };
}

export async function updateSettings(
  env: Env,
  tenant: TenantContext,
  patch: Partial<CompanySettings>,
): Promise<CompanySettings> {
  const settings = await forTenant(env, tenant, async (db) => {
    const current = await readFromDb(db, tenant.orgId);
    const next = { ...current, ...patch };
    await db.query(
      `insert into company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_at, updated_by)
       values ($1, $2, $3, $4, now(), $5)
       on conflict (org_id) do update
         set currency = excluded.currency, fiscal_year_start = excluded.fiscal_year_start,
             sales_threshold = excluded.sales_threshold, updated_at = now(), updated_by = excluded.updated_by`,
      [tenant.orgId, next.currency, next.fiscal_year_start, next.sales_threshold, tenant.userId],
    );
    return next;
  });
  // After the commit: the next read anywhere fetches the new values.
  await env.SETTINGS_KV.delete(tenantKey(tenant, "settings"));
  return settings;
}
