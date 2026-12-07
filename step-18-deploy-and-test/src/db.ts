import { Client } from "pg";
import { withSpan } from "./observability";
import type { TenantContext, TenantRoute } from "./tenant";

/**
 * Every query goes through ONE helper, forTenant(). Step 7 adds the tenant
 * router in front of it:
 *
 *   forTenant(env, tenant, fn)
 *     0. ROUTE: ask the tenant context which database this company uses
 *        (shared tier: HYPERDRIVE; dedicated tier: its own binding, such as
 *        HYPERDRIVE_ENTERPRISE). Tool code never sees this choice.
 *     1. opens a connection through that Hyperdrive as the connector role
 *        (stockroom_app: no BYPASSRLS, no schema changes, no TRUNCATE)
 *     2. BEGIN
 *     3. select set_config('app.tenant_id', <company from the verified token>, true)
 *        `true` = for this transaction only, so it can never leak into another
 *        request that reuses the pooled connection. A dedicated database has
 *        the same row-level security, so this runs there too (defence in depth).
 *     4. runs the tool's queries (row-level security filters every table)
 *     5. COMMIT (or ROLLBACK on any error)
 */

export class DatabaseNotConfigured extends Error {
  constructor(binding = "HYPERDRIVE") {
    super(`The ${binding} binding is not configured`);
  }
}

/** A binding named in the tenants table that this Worker doesn't have. */
export class TenantRouteError extends Error {}

/** Shape check for a Hyperdrive binding read by name (see hyperdriveFor). */
function isHyperdrive(value: unknown): value is Hyperdrive {
  return typeof value === "object" && value !== null && typeof (value as Hyperdrive).connectionString === "string";
}

/**
 * The Hyperdrive binding for a route. A dedicated company's binding name comes
 * from the tenants table, so it is looked up on env by NAME. Env has no index
 * signature, hence the cast; the name was already checked by the table's
 * CHECK constraint and is checked again here.
 */
export function hyperdriveFor(env: Env, binding: string): Hyperdrive {
  if (binding === "HYPERDRIVE") {
    if (!env.HYPERDRIVE?.connectionString) throw new DatabaseNotConfigured();
    return env.HYPERDRIVE;
  }
  if (!/^HYPERDRIVE_[A-Z0-9_]{1,40}$/.test(binding)) throw new TenantRouteError(`Binding name not allowed: ${binding}`);
  const value = (env as unknown as Record<string, unknown>)[binding];
  if (!isHyperdrive(value) || !value.connectionString) throw new DatabaseNotConfigured(binding);
  return value;
}

async function connect(hyperdrive: Hyperdrive): Promise<Client> {
  const db = new Client({ connectionString: hyperdrive.connectionString });
  // On Workers, the socket can report "closed" after db.end(). Without a
  // listener that late event would crash the request as an unhandled error.
  db.on("error", (err) => console.warn("postgres connection:", err.message));
  await db.connect();
  return db;
}

/** Runs fn in one transaction on `hyperdrive` with the company set. */
async function inTransaction<T>(hyperdrive: Hyperdrive, orgId: string, fn: (db: Client) => Promise<T>): Promise<T> {
  const db = await connect(hyperdrive);
  try {
    await db.query("begin");
    try {
      // The company is a PARAMETER ($1), never pasted into the SQL text.
      await db.query("select set_config('app.tenant_id', $1, true)", [orgId]);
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
}

/**
 * The router's lookup: which database a company uses. The tenants table lives
 * in the SHARED database, under the same row-level security, so a company can
 * read only its own row. No row means the shared tier.
 */
export async function lookupRoute(env: Env, orgId: string, requestId = "route"): Promise<TenantRoute> {
  return withSpan("db.lookup_route", { requestId, orgId }, async () => {
    const row = await inTransaction(hyperdriveFor(env, "HYPERDRIVE"), orgId, async (db) => {
      const { rows } = await db.query<{ tier: string; database_binding: string | null }>(
        "select tier, database_binding from tenants where org_id = $1",
        [orgId],
      );
      return rows[0];
    });
    if (!row || row.tier === "shared") return { tier: "shared", binding: "HYPERDRIVE" };
    if (row.tier === "dedicated" && row.database_binding) return { tier: "dedicated", binding: row.database_binding };
    throw new TenantRouteError("This company's database is not set up correctly.");
  });
}

/** The only way a tool reaches Neon. */
export async function forTenant<T>(
  env: Env,
  tenant: Pick<TenantContext, "orgId" | "route"> & Partial<Pick<TenantContext, "requestId">>,
  fn: (db: Client) => Promise<T>,
): Promise<T> {
  const route = await tenant.route();
  return withSpan(
    "db.transaction",
    { requestId: tenant.requestId ?? "tenant", orgId: tenant.orgId },
    () => inTransaction(hyperdriveFor(env, route.binding), tenant.orgId, fn),
    { tier: route.tier },
  );
}
