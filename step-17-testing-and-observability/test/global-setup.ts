// Runs once in Node before the tests. If a throwaway test database is
// configured (TEST_DATABASE_URL), bring it up to date with the same
// migrations as production. Without one, the database tests are skipped.
// @ts-expect-error: plain JavaScript module shared with `npm run migrate`
import { runMigrations } from "../scripts/migrate-lib.mjs";

export default async function setup(): Promise<void> {
  const shared = process.env.TEST_DATABASE_URL;
  const dedicated = process.env.TEST_DEDICATED_DATABASE_URL;
  if (!shared || !process.env.TEST_APP_DATABASE_URL || !dedicated || !process.env.TEST_DEDICATED_APP_DATABASE_URL) {
    console.log("The four TEST_*DATABASE_URL settings are not all set: database tests will be skipped.");
    return;
  }
  // Same migrations on both tiers, as `npm run migrate:all` does for real.
  await runMigrations(shared, () => {});
  await runMigrations(dedicated, () => {});
}
