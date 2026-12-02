import { Client } from "pg";
import type { Identity } from "./identity";

/**
 * Step 6: every query goes through ONE helper, forTenant().
 *
 *   forTenant(identity, fn)
 *     1. opens a connection through Hyperdrive as the connector role
 *        (stockroom_app: no BYPASSRLS, no schema changes, no TRUNCATE)
 *     2. BEGIN
 *     3. select set_config('app.tenant_id', <company from the verified token>, true)
 *        The last argument `true` makes the setting last for this transaction
 *        only, so it can never leak into another request that reuses the
 *        pooled connection.
 *     4. runs the tool's queries (row-level security filters every table)
 *     5. COMMIT (or ROLLBACK on any error)
 *
 * A query that skips forTenant has no company set, so row-level security
 * returns no rows at all: the failure is "nothing", never "someone else's data".
 */

export class DatabaseNotConfigured extends Error {
  constructor() {
    super("The HYPERDRIVE binding is not configured");
  }
}

async function connect(env: Env): Promise<Client> {
  const url = env.HYPERDRIVE?.connectionString;
  if (!url) throw new DatabaseNotConfigured();
  const db = new Client({ connectionString: url });
  // On Workers, the socket can report "closed" after db.end(). Without a
  // listener that late event would crash the request as an unhandled error.
  db.on("error", (err) => console.warn("postgres connection:", err.message));
  await db.connect();
  return db;
}

export async function forTenant<T>(
  env: Env,
  identity: Pick<Identity, "orgId">,
  fn: (db: Client) => Promise<T>,
): Promise<T> {
  const db = await connect(env);
  try {
    await db.query("begin");
    try {
      // The company is a PARAMETER ($1), never pasted into the SQL text.
      await db.query("select set_config('app.tenant_id', $1, true)", [identity.orgId]);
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
