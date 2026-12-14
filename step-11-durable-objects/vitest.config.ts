import { builtinModules } from "node:module";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { connectorUrl, newTestDatabaseName, testDatabaseUrl } from "./test/support/test-database.ts";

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
  // Two ways into it: as the owner (only the test helpers that seed data use
  // this), and as sales_app through the HYPERDRIVE binding, like the Worker.
  const ownerUrl = testDatabaseUrl(process.env.TEST_RUN_DATABASE);
  const appUrl = connectorUrl(process.env.TEST_RUN_DATABASE);
  // The Cloudflare plugin builds the HYPERDRIVE binding from wrangler.jsonc and
  // this variable, the same one `wrangler dev` reads from .env. Point it at the
  // test run's database (still as sales_app) instead of your dev database.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = appUrl;

  // A second database for the enterprise tier: the dedicated database behind
  // HYPERDRIVE_ENTERPRISE, built by the same migrations, so the tests can prove
  // a dedicated company's queries land there and nowhere else.
  process.env.TEST_RUN_DEDICATED_DATABASE ??= newTestDatabaseName();
  const dedicatedOwnerUrl = testDatabaseUrl(process.env.TEST_RUN_DEDICATED_DATABASE);
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE = connectorUrl(
    process.env.TEST_RUN_DEDICATED_DATABASE,
  );

  return {
    test: {
      projects: [
        {
          plugins: [
            cloudflareTest({
              wrangler: { configPath: "./wrangler.jsonc" },
              // Never reach Cloudflare from a test: the AI binding stays local
              // and unused, so tests need no network and no Cloudflare login.
              remoteBindings: false,
              miniflare: {
                // Test-only values, so the tests never use your .dev.vars
                // secrets. BETTER_AUTH_SECRET is not a real one: it only signs
                // cookies and keys inside the test run.
                bindings: {
                  BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
                  BETTER_AUTH_URL: "http://localhost",
                  OWNER_DATABASE_URL: ownerUrl,
                  OWNER_DEDICATED_DATABASE_URL: dedicatedOwnerUrl,
                  TEST_MIGRATIONS: migrations,
                  // embed() uses the deterministic stand-in (test-lexicon-v1),
                  // not bge-m3, so every run gives the same vectors offline.
                  EMBEDDINGS: "test",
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
