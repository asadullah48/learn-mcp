import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd) with a local D1.
// The D1 migrations are read here and applied in test/setup.ts.
//
// Database tests need a THROWAWAY Postgres (for example a Neon branch named
// step-15-test), read from .env:
//   TEST_DATABASE_URL      the OWNER role: runs migrations, writes fixtures,
//                          and inspects the catalog
//   TEST_APP_DATABASE_URL  the CONNECTOR role stockroom_app: what the Worker's
//                          HYPERDRIVE binding uses in tests
// Step 7 adds a second, DEDICATED database (the enterprise tier), also throwaway:
//   TEST_DEDICATED_DATABASE_URL      owner role on it
//   TEST_DEDICATED_APP_DATABASE_URL  connector role on it: what HYPERDRIVE_ENTERPRISE uses
// Without both pairs, the database tests are skipped and every other test runs.
// The tests never touch your dev or production branch.
try {
  process.loadEnvFile(".env");
} catch {
  // no .env: fine, database tests are skipped
}

const hasDb = Boolean(
  process.env.TEST_DATABASE_URL &&
    process.env.TEST_APP_DATABASE_URL &&
    process.env.TEST_DEDICATED_DATABASE_URL &&
    process.env.TEST_DEDICATED_APP_DATABASE_URL,
);
// Hyperdrive in tests connects straight to the test database as the connector
// role. Without one, a closed local port: tools then return their "database
// could not answer" error. Set here so the dev branch from .env is never used.
const testHyperdrive = hasDb ? process.env.TEST_APP_DATABASE_URL! : "postgresql://nobody:none@127.0.0.1:9/none";
const testDedicated = hasDb ? process.env.TEST_DEDICATED_APP_DATABASE_URL! : "postgresql://nobody:none@127.0.0.1:9/none";
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = testHyperdrive;
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE = testDedicated;

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        // Step 8: never reach Cloudflare from tests. The AI binding stays
        // local (unusable), and EMBEDDER below makes embed() use the offline
        // test embedder, so tests and CI need no network and no login.
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only values. The real secret lives in .dev.vars / wrangler secret.
            BETTER_AUTH_URL: "https://test.example.com",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            // Step 16: test-only key for sealed confirmations (at least 32 bytes).
            CONFIRM_HMAC_KEY: "test-only-confirm-key-0123456789-abcdefghij",
            // Step 20: a test-only webhook secret. No Stripe API key, so tests
            // never reach Stripe (upgrade_plan answers "not configured").
            STRIPE_WEBHOOK_SECRET: "whsec_test_only_0123456789abcdef",
            STRIPE_SECRET_KEY: "",
            STRIPE_PRICE_PRO: "",
            STRIPE_PRICE_TEAM: "",
            // Tests sign up many users in seconds; the real Worker keeps limits on.
            AUTH_RATE_LIMIT: "off",
            EMBEDDER: "test",
            TEST_OWNER_DATABASE_URL: hasDb ? process.env.TEST_DATABASE_URL! : "",
            TEST_APP_DATABASE_URL: hasDb ? process.env.TEST_APP_DATABASE_URL! : "",
            TEST_DEDICATED_OWNER_DATABASE_URL: hasDb ? process.env.TEST_DEDICATED_DATABASE_URL! : "",
            TEST_DEDICATED_APP_DATABASE_URL: hasDb ? process.env.TEST_DEDICATED_APP_DATABASE_URL! : "",
          },
          hyperdrives: { HYPERDRIVE: testHyperdrive, HYPERDRIVE_ENTERPRISE: testDedicated },
        },
      }),
    ],
    test: {
      globalSetup: ["./test/global-setup.ts"],
      setupFiles: ["./test/setup.ts"],
      // Run test files sequentially when hitting remote Neon over WAN to avoid deadlocks/timeouts.
      fileParallelism: !hasDb,
      // The OAuth flow does real key and password hashing, so allow more than 5 s.
      testTimeout: hasDb ? 120_000 : 30_000,
      hookTimeout: hasDb ? 60_000 : 30_000,
    },
  };
});
