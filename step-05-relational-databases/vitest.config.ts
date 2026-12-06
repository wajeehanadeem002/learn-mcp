import { builtinModules } from "node:module";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { newTestDatabaseName, testDatabaseUrl } from "./test/support/test-database.ts";

/** Modules the runtime supplies, so they must not be bundled into pg. */
function isRuntimeModule(id: string): boolean {
  return builtinModules.includes(id.replace(/^node:/, "")) || id.startsWith("cloudflare:") || id === "pg-native";
}

// Two groups of tests:
//   workers  the server itself, inside the real Workers runtime (workerd),
//            using the same wrangler.jsonc as `wrangler dev` and `wrangler deploy`
//   node     the migration runner, which runs in Node like `npm run pg:migrate`
export default defineConfig(async () => {
  // Read Better Auth's migrations here, in Node, so test/database.ts can apply
  // them to the test run's own local D1 database inside workerd.
  const migrations = await readD1Migrations("./migrations");

  // This run's own Postgres database. Only its name is chosen here; the
  // workers project's globalSetup creates it, migrates it and drops it.
  process.env.TEST_RUN_DATABASE ??= newTestDatabaseName();
  const runDatabaseUrl = testDatabaseUrl(process.env.TEST_RUN_DATABASE);

  return {
    test: {
      projects: [
        {
          plugins: [
            cloudflareTest({
              wrangler: { configPath: "./wrangler.jsonc" },
              miniflare: {
                // Test-only values, so the tests never use your .dev.vars
                // secrets. BETTER_AUTH_SECRET is not a real one: it only signs
                // cookies and keys inside the test run.
                bindings: {
                  BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
                  BETTER_AUTH_URL: "http://localhost",
                  DATABASE_URL: runDatabaseUrl,
                  TEST_MIGRATIONS: migrations,
                },
              },
            }),
          ],
          test: {
            name: "workers",
            include: ["test/**/*.test.ts"],
            exclude: ["test/node/**", "**/node_modules/**"],
            globalSetup: ["./test/global-setup.ts"],
            // pg is CommonJS that requires its own files by relative path,
            // which workerd's test module loader can't resolve. Bundling it
            // with Vite first fixes that (Wrangler bundles it for deploys).
            // Its Node built-ins (net, tls, util...), cloudflare:sockets and the
            // optional pg-native stay imports: workerd provides the first two.
            deps: {
              optimizer: {
                ssr: {
                  enabled: true,
                  include: ["pg"],
                  rolldownOptions: { external: isRuntimeModule },
                },
              },
            },
            // The first request in a test file pays a one-time cost of several
            // seconds to load Better Auth and its plugins into workerd, often
            // inside beforeAll. Everything after it runs in milliseconds.
            testTimeout: 30_000,
            hookTimeout: 60_000,
          },
        },
        {
          test: {
            name: "node",
            include: ["test/node/**/*.test.ts"],
            environment: "node",
            // Each runner test creates a database on Neon, which takes a second or two.
            testTimeout: 60_000,
            hookTimeout: 60_000,
          },
        },
      ],
    },
  };
});
