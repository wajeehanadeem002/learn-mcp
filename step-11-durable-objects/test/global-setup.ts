/**
 * Runs once, in Node, before the Workers tests start: creates this run's own
 * Postgres databases, applies db/migrations/ to each with the same runner as
 * `npm run pg:migrate`, and returns a teardown that drops them after the run.
 *
 * Two databases, like production's two tiers:
 *   TEST_RUN_DATABASE            the shared database (HYPERDRIVE)
 *   TEST_RUN_DEDICATED_DATABASE  the enterprise tier's own database (HYPERDRIVE_ENTERPRISE)
 *
 * vitest.config.ts chose their names and gave the Worker under test two ways
 * into each: a Hyperdrive binding (as sales_app, like production) and an
 * owner URL (for the test helpers that seed data).
 */
import { Client } from "pg";
import {
  applyRealMigrations,
  createTestDatabase,
  dropStaleTestDatabases,
  dropTestDatabase,
  testDatabaseUrl,
} from "./support/test-database.ts";

export default async function setup(): Promise<() => Promise<void>> {
  const names = [process.env.TEST_RUN_DATABASE, process.env.TEST_RUN_DEDICATED_DATABASE];
  if (!names[0] || !names[1]) throw new Error("TEST_RUN_DATABASE and TEST_RUN_DEDICATED_DATABASE were not set by vitest.config.ts.");
  const databases = names as string[];

  await dropStaleTestDatabases();
  const created: string[] = [];
  try {
    for (const name of databases) {
      await createTestDatabase(name);
      created.push(name);
      const client = new Client({ connectionString: testDatabaseUrl(name) });
      client.on("error", (error) => console.error("Postgres connection error (test setup)", error));
      await client.connect();
      try {
        await applyRealMigrations(client);
      } finally {
        await client.end();
      }
    }
  } catch (error) {
    for (const name of created) await dropTestDatabase(name);
    throw error;
  }

  return async () => {
    for (const name of databases) await dropTestDatabase(name);
  };
}
