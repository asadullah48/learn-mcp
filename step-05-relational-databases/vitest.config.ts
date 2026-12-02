import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd) with a local D1.
// The D1 migrations are read here and applied in test/setup.ts.
//
// Database tests need a THROWAWAY Postgres (for example a Neon branch named
// step-05-test) in TEST_DATABASE_URL, read from .dev.vars. Without it they
// are skipped and every other test still runs. The tests never use
// DATABASE_URL, so they can't write to your dev or production branch.
try {
  process.loadEnvFile(".dev.vars");
} catch {
  // no .dev.vars: fine, database tests are skipped
}

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only values. The real secret lives in .dev.vars / wrangler secret.
            BETTER_AUTH_URL: "https://test.example.com",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            // Tests sign up many users in seconds; the real Worker keeps limits on.
            AUTH_RATE_LIMIT: "off",
            // Overrides any DATABASE_URL from .dev.vars on purpose.
            DATABASE_URL: process.env.TEST_DATABASE_URL ?? "",
          },
        },
      }),
    ],
    test: {
      globalSetup: ["./test/global-setup.ts"],
      setupFiles: ["./test/setup.ts"],
      // The OAuth flow does real key and password hashing, so allow more than 5 s.
      testTimeout: 30_000,
      hookTimeout: 30_000,
    },
  };
});
