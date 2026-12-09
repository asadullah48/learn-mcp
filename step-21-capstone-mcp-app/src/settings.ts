import type { Client } from "pg";

/**
 * Per-company settings, in the company_settings table under row-level
 * security. Read straight from Neon on each call: they are one tiny row, so
 * a Workers KV cache would add a second store and up to a minute of stale
 * answers for no real gain (the KV extra was left out; see NOTES.md).
 */

export interface CompanySettings {
  currency: string;
  delivery_reminder_days: number;
}

export const DEFAULT_SETTINGS: CompanySettings = { currency: "PKR", delivery_reminder_days: 3 };

export async function readSettings(db: Client, orgId: string): Promise<CompanySettings> {
  const { rows } = await db.query<CompanySettings>(
    `select currency, delivery_reminder_days from company_settings where org_id = $1`,
    [orgId],
  );
  return rows[0] ?? DEFAULT_SETTINGS;
}

export async function saveSettings(db: Client, orgId: string, userId: string, patch: Partial<CompanySettings>): Promise<CompanySettings> {
  const next = { ...(await readSettings(db, orgId)), ...patch };
  await db.query(
    `insert into company_settings (org_id, currency, delivery_reminder_days, updated_at, updated_by)
     values ($1, $2, $3, now(), $4)
     on conflict (org_id) do update
       set currency = excluded.currency, delivery_reminder_days = excluded.delivery_reminder_days,
           updated_at = now(), updated_by = excluded.updated_by`,
    [orgId, next.currency, next.delivery_reminder_days, userId],
  );
  return next;
}
