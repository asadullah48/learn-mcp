// Run with: npm run migrate   (reads MIGRATION_DATABASE_URL from .env)
// Migrations run as the OWNER role, never as the connector role the Worker uses.
import { runMigrations } from "./migrate-lib.mjs";

const url = process.env.MIGRATION_DATABASE_URL;
if (!url) {
  console.error("MIGRATION_DATABASE_URL is not set. Put the OWNER connection string in .env (never in code or git).");
  process.exit(1);
}
try {
  await runMigrations(url);
} catch (err) {
  console.error(`FAILED ${err.message}`);
  process.exitCode = 1;
}
