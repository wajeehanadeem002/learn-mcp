import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Run the tests inside the real Workers runtime (workerd), using the same
// wrangler.jsonc as `wrangler dev` and `wrangler deploy`.
export default defineConfig(async () => {
  // Read Better Auth's migrations here, in Node, so test/database.ts can apply
  // them to the test run's own local D1 database inside workerd.
  const migrations = await readD1Migrations("./migrations");

  return {
    test: {
      // The first request in a test file pays a one-time cost of several
      // seconds to load Better Auth and its plugins into workerd, often inside
      // beforeAll. Everything after it runs in milliseconds.
      testTimeout: 30_000,
      hookTimeout: 60_000,
    },
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // Test-only values, so the tests never need your .dev.vars. The secret
          // is not a real one: it only signs cookies and keys inside the test run.
          bindings: {
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            BETTER_AUTH_URL: "http://localhost",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
  };
});
