import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Create the auth tables in the local test D1 before the tests run, using
// the same migration file you apply to the real D1.
const migrations = (env as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS;
await applyD1Migrations(env.AUTH_DB, migrations);
