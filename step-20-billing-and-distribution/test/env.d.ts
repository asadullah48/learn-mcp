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

// Vite's ?raw import: the tests read the sample policies as plain text.
declare module "*.md?raw" {
  const text: string;
  export default text;
}

// Step 20: the billing migration, to check its plans match the code.
declare module "*.sql?raw" {
  const text: string;
  export default text;
}

// The same for the step 12 sample CSV in samples/.
declare module "*.csv?raw" {
  const text: string;
  export default text;
}
