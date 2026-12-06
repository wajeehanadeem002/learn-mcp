/**
 * Throwaway Postgres databases for the tests (runs in Node, not in workerd).
 *
 * The tests never use a mock database: a mock can't tell you that a SQL
 * statement is wrong. Instead each test run creates its own database, named
 * test_run_<unix seconds>_<random>, on the server TEST_DATABASE_URL points at
 * (your step-06-dev branch), applies the real migrations to it, and drops it
 * at the end. Your dev data in neondb is never touched.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { Client, type ClientBase } from "pg";
import { applyMigrations } from "../../db/migrate.ts";

const NAME = /^test_run_(\d+)_[0-9a-f]{6}$/;

/** TEST_DATABASE_URL from the environment (CI), or from .dev.vars (your machine). */
export function adminUrl(): string {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
  const file = join(process.cwd(), ".dev.vars");
  const value = existsSync(file) ? parseEnv(readFileSync(file, "utf8")).TEST_DATABASE_URL : undefined;
  if (!value) {
    // Fail loudly: silently skipping the database tests would hide broken SQL.
    throw new Error(
      "TEST_DATABASE_URL is not set. Add your step-06-dev branch's direct connection string to .dev.vars " +
        "(see .dev.vars.example). Each test run creates and drops its own database there.",
    );
  }
  return value;
}

const CONNECTOR_VAR = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";

/**
 * The connection string for a test database as sales_app, the connector role
 * the Worker uses. Built from your local Hyperdrive string (the dev branch, as
 * sales_app, in .env) with the database name swapped, so the tests run the
 * Worker with exactly the rights it has in production: no more.
 */
export function connectorUrl(name: string): string {
  let value = process.env[CONNECTOR_VAR];
  const file = join(process.cwd(), ".env");
  if (!value && existsSync(file)) value = parseEnv(readFileSync(file, "utf8"))[CONNECTOR_VAR];
  if (!value) {
    throw new Error(
      `${CONNECTOR_VAR} is not set. Add your step-06-dev branch's direct connection string for the sales_app role ` +
        "to .env (see .dev.vars.example). The tests connect as that role, like the Worker does.",
    );
  }
  const url = new URL(value);
  if (decodeURIComponent(url.username) !== "sales_app") {
    // Connecting as the owner would hide every missing grant and, with FORCE
    // off or BYPASSRLS on, every row-level security bug.
    throw new Error(`${CONNECTOR_VAR} must log in as sales_app, not ${url.username}.`);
  }
  url.pathname = `/${checkedName(name)}`;
  return url.toString();
}

/** A new, unique name for a test database. */
export function newTestDatabaseName(): string {
  return `test_run_${Math.floor(Date.now() / 1000)}_${randomBytes(3).toString("hex")}`;
}

/** The connection string for a test database on the same server. */
export function testDatabaseUrl(name: string): string {
  const url = new URL(adminUrl());
  url.pathname = `/${checkedName(name)}`;
  return url.toString();
}

export async function createTestDatabase(name: string): Promise<void> {
  // A database name can't be a query parameter, so only names we generated,
  // checked against a strict pattern, are ever put into the statement.
  await withAdmin((admin) => admin.query(`CREATE DATABASE "${checkedName(name)}"`));
}

export async function dropTestDatabase(name: string): Promise<void> {
  // WITH (FORCE) closes any connection a failed test left open.
  await withAdmin((admin) => admin.query(`DROP DATABASE IF EXISTS "${checkedName(name)}" WITH (FORCE)`));
}

// Names the lock below. Any fixed number works.
const BRANCH_MIGRATION_LOCK = 2026_06;

/**
 * Applies db/migrations/ to a test database, one test database at a time.
 *
 * Every test database is on your dev branch, and 0005 changes the sales_app
 * role, which belongs to the whole branch, not to one database. Two test
 * databases migrating at once would both update that one role, and Postgres
 * refuses the second ("tuple concurrently updated"). The runner's own lock
 * can't stop that: an advisory lock only covers one database. So this takes
 * a lock in the database every run shares (TEST_DATABASE_URL's) for as long
 * as the migrations run.
 */
export async function applyRealMigrations(client: ClientBase): Promise<void> {
  const dir = join(import.meta.dirname, "..", "..", "db", "migrations");
  await withAdmin(async (admin) => {
    await admin.query("SELECT pg_advisory_lock($1)", [BRANCH_MIGRATION_LOCK]);
    try {
      await applyMigrations(client, dir);
    } finally {
      await admin.query("SELECT pg_advisory_unlock($1)", [BRANCH_MIGRATION_LOCK]);
    }
  });
}

/** Drops test databases more than an hour old, left behind by runs that crashed. */
export async function dropStaleTestDatabases(maxAgeSeconds = 3600): Promise<void> {
  const cutoff = Math.floor(Date.now() / 1000) - maxAgeSeconds;
  const { rows } = await withAdmin((admin) =>
    admin.query<{ datname: string }>(`SELECT datname FROM pg_database WHERE datname LIKE 'test\\_run\\_%'`),
  );
  for (const { datname } of rows) {
    const match = NAME.exec(datname);
    if (match && Number(match[1]) < cutoff) await dropTestDatabase(datname);
  }
}

async function withAdmin<T>(work: (admin: Client) => Promise<T>): Promise<T> {
  const admin = new Client({ connectionString: adminUrl() });
  admin.on("error", (error) => console.error("Postgres connection error (test admin)", error));
  await admin.connect();
  try {
    return await work(admin);
  } finally {
    await admin.end();
  }
}

function checkedName(name: string): string {
  if (!NAME.test(name)) throw new Error(`Refusing to touch "${name}": test databases are named test_run_<seconds>_<hex>.`);
  return name;
}
