// Runs once in Node before the tests. If a throwaway test database is
// configured, bring it up to date with the same migrations as production.
// Without one, the database tests are skipped.
// @ts-expect-error: plain JavaScript module shared with `npm run migrate`
import { runMigrations } from "../scripts/migrate-lib.mjs";

export default async function setup(): Promise<void> {
  if (!process.env.TEST_DATABASE_URL || !process.env.TEST_APP_DATABASE_URL) {
    console.log("TEST_DATABASE_URL and TEST_APP_DATABASE_URL are not both set: database tests will be skipped.");
    return;
  }
  await runMigrations(process.env.TEST_DATABASE_URL, () => {});
}
