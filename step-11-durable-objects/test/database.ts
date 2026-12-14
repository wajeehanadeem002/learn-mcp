import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";

/**
 * Creates Better Auth's tables in the test run's local D1 database, from the
 * same migrations/ files that `npm run db:migrate:*` applies. Already-applied
 * migrations are skipped, so every test file can call this in beforeAll.
 *
 * Why not a Vitest setupFiles entry: a setup file runs before a test file's
 * vi.mock() calls are registered and loads the Worker early, so the mocks the
 * tests rely on (such as the McpServer counter) would never apply.
 */
export async function migrateTestDatabase(): Promise<void> {
  const migrations = (env as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS;
  await applyD1Migrations(env.DB, migrations);
}
