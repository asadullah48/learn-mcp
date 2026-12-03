import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd) with a local D1
// and KV. The D1 migrations are read here and applied in test/setup.ts, so
// the tests use the same auth schema as production.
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
          },
        },
      }),
    ],
    // The OAuth flow does real key and password hashing, so allow more than 5 s.
    test: { setupFiles: ["./test/setup.ts"], testTimeout: 30_000, hookTimeout: 60_000 },
  };
});
