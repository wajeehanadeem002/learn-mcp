/**
 * The migration runner, against real Postgres. Each test gets its own
 * throwaway database and its own folder of migration files.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { applyMigrations, migrationStatus } from "../../db/migrate.ts";
import {
  createTestDatabase,
  dropTestDatabase,
  newTestDatabaseName,
  testDatabaseUrl,
} from "../support/test-database.ts";

const databases: string[] = [];
const clients: Client[] = [];
const folders: string[] = [];

afterAll(async () => {
  await Promise.all(clients.map((c) => c.end()));
  await Promise.all(databases.map((name) => dropTestDatabase(name)));
  await Promise.all(folders.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function freshDatabase(): Promise<Client> {
  const name = newTestDatabaseName();
  await createTestDatabase(name);
  databases.push(name);
  const client = new Client({ connectionString: testDatabaseUrl(name) });
  client.on("error", (error) => console.error("Postgres connection error (runner test)", error));
  await client.connect();
  clients.push(client);
  return client;
}

async function migrationsFolder(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "migrations-"));
  folders.push(dir);
  for (const [file, sql] of Object.entries(files)) await writeFile(join(dir, file), sql);
  return dir;
}

async function history(client: Client): Promise<string[]> {
  const { rows } = await client.query<{ version: string }>("SELECT version FROM schema_migrations ORDER BY version");
  return rows.map((r) => r.version);
}

describe("the migration runner", () => {
  it("applies files in number order, once each", async () => {
    const db = await freshDatabase();
    // 0002 needs the table 0001 creates, so the wrong order would fail.
    const dir = await migrationsFolder({
      "0002_add_widget.sql": "INSERT INTO widgets (name) VALUES ('first');",
      "0001_create_widgets.sql": "CREATE TABLE widgets (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL);",
    });

    const first = await applyMigrations(db, dir);
    expect(first.map((m) => m.version)).toEqual(["0001", "0002"]);

    const second = await applyMigrations(db, dir);
    expect(second).toEqual([]);
    expect(await history(db)).toEqual(["0001", "0002"]);
    const { rows } = await db.query("SELECT name FROM widgets");
    expect(rows).toEqual([{ name: "first" }]);
  });

  it("applies only the new file when one is added later", async () => {
    const db = await freshDatabase();
    const dir = await migrationsFolder({ "0001_create_widgets.sql": "CREATE TABLE widgets (id int PRIMARY KEY);" });
    await applyMigrations(db, dir);

    await writeFile(join(dir, "0002_create_gadgets.sql"), "CREATE TABLE gadgets (id int PRIMARY KEY);");
    const applied = await applyMigrations(db, dir);
    expect(applied.map((m) => m.version)).toEqual(["0002"]);

    const status = await migrationStatus(db, dir);
    expect(status.map((s) => [s.version, s.appliedAt !== null])).toEqual([
      ["0001", true],
      ["0002", true],
    ]);
  });

  it("rolls back a failing file completely and doesn't record it", async () => {
    const db = await freshDatabase();
    const dir = await migrationsFolder({
      "0001_create_widgets.sql": "CREATE TABLE widgets (id int PRIMARY KEY);",
      "0002_half_done.sql": "CREATE TABLE gadgets (id int PRIMARY KEY);\nSELECT 1 / 0;",
    });

    await expect(applyMigrations(db, dir)).rejects.toThrow(/0002_half_done\.sql failed, so it was rolled back/);
    expect(await history(db)).toEqual(["0001"]);
    const { rows } = await db.query("SELECT to_regclass('public.gadgets') AS gadgets");
    expect(rows[0].gadgets).toBeNull();
  });

  it("refuses to run when an applied file was edited", async () => {
    const db = await freshDatabase();
    const dir = await migrationsFolder({ "0001_create_widgets.sql": "CREATE TABLE widgets (id int PRIMARY KEY);" });
    await applyMigrations(db, dir);

    await writeFile(join(dir, "0001_create_widgets.sql"), "CREATE TABLE widgets (id bigint PRIMARY KEY);");
    await writeFile(join(dir, "0002_create_gadgets.sql"), "CREATE TABLE gadgets (id int PRIMARY KEY);");

    await expect(applyMigrations(db, dir)).rejects.toThrow(/edited after it was applied/);
    // Nothing after the edited file runs either.
    expect(await history(db)).toEqual(["0001"]);
  });

  it("refuses to run when an applied file was deleted", async () => {
    const db = await freshDatabase();
    const dir = await migrationsFolder({ "0001_create_widgets.sql": "CREATE TABLE widgets (id int PRIMARY KEY);" });
    await applyMigrations(db, dir);
    await rm(join(dir, "0001_create_widgets.sql"));

    await expect(applyMigrations(db, dir)).rejects.toThrow(/missing from db\/migrations/);
  });

  it("rejects a misnamed file instead of skipping it", async () => {
    const dir = await migrationsFolder({ "1_create_widgets.sql": "CREATE TABLE widgets (id int);" });
    const db = await freshDatabase();
    await expect(applyMigrations(db, dir)).rejects.toThrow(/must be named NNNN_lower_snake_name\.sql/);
  });
});
