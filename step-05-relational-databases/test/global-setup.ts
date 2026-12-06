/**
 * Runs once, in Node, before the Workers tests start: creates this run's own
 * Postgres database, applies db/migrations/ to it with the same runner as
 * `npm run pg:migrate`, and returns a teardown that drops it after the run.
 *
 * vitest.config.ts chose the database's name and gave its URL to the Worker
 * under test as DATABASE_URL.
 */
import { join } from "node:path";
import { Client } from "pg";
import { applyMigrations } from "../db/migrate.ts";
import {
  createTestDatabase,
  dropStaleTestDatabases,
  dropTestDatabase,
  testDatabaseUrl,
} from "./support/test-database.ts";

export default async function setup(): Promise<() => Promise<void>> {
  const name = process.env.TEST_RUN_DATABASE;
  if (!name) throw new Error("TEST_RUN_DATABASE was not set by vitest.config.ts.");

  await dropStaleTestDatabases();
  await createTestDatabase(name);

  const client = new Client({ connectionString: testDatabaseUrl(name) });
  client.on("error", (error) => console.error("Postgres connection error (test setup)", error));
  await client.connect();
  try {
    await applyMigrations(client, join(import.meta.dirname, "..", "db", "migrations"));
  } catch (error) {
    await client.end();
    await dropTestDatabase(name);
    throw error;
  }
  await client.end();

  return () => dropTestDatabase(name);
}
