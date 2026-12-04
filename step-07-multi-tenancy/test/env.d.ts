// Test-only bindings, set in vitest.config.ts (never in production).
interface TestBindings {
  TEST_OWNER_DATABASE_URL: string;
  TEST_APP_DATABASE_URL: string;
  TEST_DEDICATED_OWNER_DATABASE_URL: string;
  TEST_DEDICATED_APP_DATABASE_URL: string;
}
interface Env extends TestBindings {}
declare namespace Cloudflare {
  interface Env extends TestBindings {}
}
