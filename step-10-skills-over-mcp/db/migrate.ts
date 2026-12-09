/**
 * A small migration runner for the business database (Neon Postgres).
 *
 * A migration is a numbered SQL file in db/migrations/, such as
 * 0001_staging_flat_sales.sql. The runner applies the files that haven't run
 * yet, in number order, and records each one in public.schema_migrations, so
 * every database (your dev branch, the step-10 branch, each test run's
 * database) ends up with the same tables, built the same way.
 *
 * Rules it enforces (book lesson 19.6):
 *   - Each file runs once. A second run applies nothing.
 *   - Each file runs in its own transaction, together with the row that
 *     records it: a file that fails leaves no half-made tables and no record.
 *   - Applied files are never edited. Each file's SHA-256 is stored; if a file
 *     on disk no longer matches, the runner stops. Change the schema with a
 *     NEW numbered file instead.
 *   - Migrations only go forward. There are no "down" files.
 *
 * Don't put BEGIN or COMMIT in a migration file: the runner adds them.
 *
 * From 0006, every business table has row-level security. A migration that
 * reads or writes company rows sets the company first, inside the file:
 *   SELECT set_config('app.tenant_id', '<org id>', true);
 * The runner sets none: a schema change belongs to no company.
 *
 * This file runs in Node (the npm scripts and the test setup), never in the
 * Worker: the Worker only reads data.
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ClientBase } from "pg";

export type Migration = {
  /** The four-digit number, e.g. "0001". Files run in this order. */
  version: string;
  /** The rest of the file name, e.g. "staging_flat_sales". */
  name: string;
  sql: string;
  /** SHA-256 of the file's contents, to catch an applied file that was edited. */
  checksum: string;
};

export type MigrationState = Migration & { appliedAt: Date | null };

const FILE_NAME = /^(\d{4})_([a-z0-9_]+)\.sql$/;

// Any fixed number works: it names the lock that stops two runs (say, two
// terminals, or a test run and you) from applying the same files at once.
const LOCK_ID = 2026_05;

/** Reads db/migrations/ and returns the files in the order they must run. */
export async function readMigrations(dir: string): Promise<Migration[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const migrations: Migration[] = [];
  for (const file of files) {
    const match = FILE_NAME.exec(file);
    if (!match) {
      // A misnamed file would otherwise be skipped silently, so stop.
      throw new Error(`${file}: migration files must be named NNNN_lower_snake_name.sql, e.g. 0001_create_customers.sql`);
    }
    const [, version, name] = match;
    if (migrations.some((m) => m.version === version)) {
      throw new Error(`Two migration files share the number ${version}. Give each file its own number.`);
    }
    const sql = await readFile(join(dir, file), "utf8");
    migrations.push({ version, name, sql, checksum: sha256(sql) });
  }
  return migrations;
}

/**
 * Applies every migration that hasn't run yet, in order, and returns the ones
 * it applied. Throws (and applies nothing more) if an applied file was edited
 * or deleted, or if a file fails.
 */
export async function applyMigrations(
  client: ClientBase,
  dir: string,
  log: (line: string) => void = () => {},
): Promise<Migration[]> {
  const migrations = await readMigrations(dir);
  await client.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
  try {
    await ensureHistoryTable(client);
    const applied = await readApplied(client);
    checkHistory(migrations, applied);

    const pending = migrations.filter((m) => !applied.has(m.version));
    for (const migration of pending) {
      const label = `${migration.version}_${migration.name}.sql`;
      await client.query("BEGIN");
      try {
        // No parameters, so pg sends the whole file as one simple query and
        // Postgres runs every statement in it.
        await client.query(migration.sql);
        await client.query(
          "INSERT INTO public.schema_migrations (version, name, checksum) VALUES ($1, $2, $3)",
          [migration.version, migration.name, migration.checksum],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`${label} failed, so it was rolled back and nothing from it was kept: ${errorMessage(error)}`, {
          cause: error,
        });
      }
      log(`applied ${label}`);
    }
    return pending;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]);
  }
}

/** Every migration file, with when it was applied (null if it hasn't run yet). */
export async function migrationStatus(client: ClientBase, dir: string): Promise<MigrationState[]> {
  const migrations = await readMigrations(dir);
  await ensureHistoryTable(client);
  const applied = await readApplied(client);
  checkHistory(migrations, applied);
  return migrations.map((m) => ({ ...m, appliedAt: applied.get(m.version)?.appliedAt ?? null }));
}

type AppliedRow = { version: string; name: string; checksum: string; appliedAt: Date };

async function ensureHistoryTable(client: ClientBase): Promise<void> {
  // One row per applied file. version is the primary key, so the same file
  // can never be recorded twice.
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      version    text        PRIMARY KEY CHECK (version ~ '^[0-9]{4}$'),
      name       text        NOT NULL,
      checksum   text        NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

async function readApplied(client: ClientBase): Promise<Map<string, AppliedRow>> {
  const { rows } = await client.query<AppliedRow>(
    `SELECT version, name, checksum, applied_at AS "appliedAt" FROM public.schema_migrations ORDER BY version`,
  );
  return new Map(rows.map((row) => [row.version, row]));
}

/** Stops if the files on disk no longer match what this database already ran. */
function checkHistory(migrations: Migration[], applied: Map<string, AppliedRow>): void {
  for (const row of applied.values()) {
    const file = migrations.find((m) => m.version === row.version);
    if (!file) {
      throw new Error(
        `This database already ran migration ${row.version}_${row.name}.sql, but that file is missing from db/migrations/. Restore it; never delete an applied migration.`,
      );
    }
    if (file.checksum !== row.checksum) {
      throw new Error(
        `${file.version}_${file.name}.sql was edited after it was applied to this database. Undo the edit and make the change in a new numbered migration instead.`,
      );
    }
  }
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
