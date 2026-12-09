import { Client } from "pg";
import { withSpan } from "./observability";
import type { TenantContext } from "./tenant";

/**
 * Every query goes through ONE helper, forTenant():
 *
 *   forTenant(env, tenant, fn)
 *     1. opens a connection through Hyperdrive as the connector role
 *        (stockroom_app: no BYPASSRLS, no schema changes, no TRUNCATE)
 *     2. BEGIN
 *     3. select set_config('app.tenant_id', <company from the verified token>, true)
 *        `true` = for this transaction only, so it can never leak into another
 *        request that reuses the pooled connection.
 *     4. runs the tool's queries (row-level security filters every table)
 *     5. COMMIT (or ROLLBACK on any error)
 *
 * Stockroom Inventory keeps every company in one shared database, so there is
 * no tenant router here (the enterprise tier was left out; see NOTES.md).
 */

export class DatabaseNotConfigured extends Error {
  constructor() {
    super("The HYPERDRIVE binding is not configured");
  }
}

async function connect(hyperdrive: Hyperdrive): Promise<Client> {
  const db = new Client({ connectionString: hyperdrive.connectionString });
  // On Workers, the socket can report "closed" after db.end(). Without a
  // listener that late event would crash the request as an unhandled error.
  db.on("error", (err) => console.warn("postgres connection:", err.message));
  await db.connect();
  return db;
}

/** The only way any code reaches Neon. */
export async function forTenant<T>(
  env: Env,
  tenant: Pick<TenantContext, "orgId"> & Partial<Pick<TenantContext, "requestId">>,
  fn: (db: Client) => Promise<T>,
): Promise<T> {
  if (!env.HYPERDRIVE?.connectionString) throw new DatabaseNotConfigured();
  return withSpan("db.transaction", { requestId: tenant.requestId ?? "tenant", orgId: tenant.orgId }, async () => {
    const db = await connect(env.HYPERDRIVE);
    try {
      await db.query("begin");
      try {
        // The company is a PARAMETER ($1), never pasted into the SQL text.
        await db.query("select set_config('app.tenant_id', $1, true)", [tenant.orgId]);
        const result = await fn(db);
        await db.query("commit");
        return result;
      } catch (err) {
        await db.query("rollback").catch(() => {});
        throw err;
      }
    } finally {
      await db.end();
    }
  });
}
