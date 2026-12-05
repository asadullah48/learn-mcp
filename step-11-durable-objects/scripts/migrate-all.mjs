// Run with: npm run migrate:all   (reads .env)
//
// Applies the SAME numbered migrations to every tenant database:
//   1. the shared database          MIGRATION_DATABASE_URL
//   2. every dedicated database     each DEDICATED_<NAME>_MIGRATION_DATABASE_URL line
// Every database must end up at the same version, so a tool works the same
// whichever tier a company is on. It stops at the first failure and says which
// database and file failed; the databases already done stay done (each file is
// its own transaction, and a re-run skips what already ran).
// Connection strings are the OWNER role's and are never printed.
import { runMigrations } from "./migrate-lib.mjs";

const targets = [];
if (process.env.MIGRATION_DATABASE_URL) targets.push(["shared", process.env.MIGRATION_DATABASE_URL]);
for (const [key, value] of Object.entries(process.env)) {
  const m = /^DEDICATED_([A-Z0-9_]+)_MIGRATION_DATABASE_URL$/.exec(key);
  if (m && value) targets.push([`dedicated ${m[1].toLowerCase()}`, value]);
}
if (targets.length === 0) {
  console.error("No databases found. Set MIGRATION_DATABASE_URL (and DEDICATED_<NAME>_MIGRATION_DATABASE_URL lines) in .env.");
  process.exit(1);
}

for (const [name, url] of targets) {
  console.log(`== ${name}`);
  try {
    await runMigrations(url, (line) => console.log(`   ${line}`));
  } catch (err) {
    console.error(`FAILED on ${name}: ${err.message}`);
    process.exit(1);
  }
}
console.log(`All ${targets.length} databases are at the same migration.`);
