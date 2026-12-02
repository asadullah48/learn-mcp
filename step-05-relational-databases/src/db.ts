import { Client } from "pg";

/**
 * Opens one Postgres connection for one piece of work, then closes it.
 *
 * Why a new connection each time: a Worker must not keep state (including an
 * open socket) between requests. Step 6 puts Hyperdrive in front of Neon so
 * these short connections become cheap.
 *
 * Tools never build SQL from model input: every query is fixed text with
 * $1, $2 parameters, and the company always comes from the verified identity.
 */
export async function withDb<T>(env: Env, fn: (db: Client) => Promise<T>): Promise<T> {
  if (!env.DATABASE_URL) throw new DatabaseNotConfigured();
  const db = new Client({ connectionString: env.DATABASE_URL });
  // On Workers, the socket can report "closed" after db.end(). Without a
  // listener that late event would crash the request as an unhandled error.
  db.on("error", (err) => console.warn("postgres connection:", err.message));
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

export class DatabaseNotConfigured extends Error {
  constructor() {
    super("DATABASE_URL is not set");
  }
}
