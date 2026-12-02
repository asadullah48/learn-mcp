// Run with: npm run migrate   (reads DATABASE_URL from .dev.vars)
import { runMigrations } from "./migrate-lib.mjs";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set. Put it in .dev.vars (never in code or git).");
  process.exit(1);
}
try {
  await runMigrations(url);
} catch (err) {
  console.error(`FAILED ${err.message}`);
  process.exitCode = 1;
}
