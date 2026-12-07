/**
 * Applies (or lists) the same numbered migrations on EVERY tenant database:
 * the shared one and each dedicated one. A dedicated database that falls
 * behind would break its company's tools at the next deploy, so they all move
 * together (TENANCY.md, section 3).
 *
 *   npm run pg:migrate:all          every database on the dev branch       (.env.step-07-dev)
 *   npm run pg:status:all           list each database's state there
 *   npm run pg:migrate:all:step     every database on the step-07 branch   (.env.step-07)
 *   npm run pg:status:all:step
 *
 * The databases come from the env file, as the OWNER's direct strings:
 *   DATABASE_URL                       the shared database
 *   DATABASE_URL_HYPERDRIVE_<NAME>     the dedicated database behind the Worker's
 *                                      HYPERDRIVE_<NAME> binding
 *
 * The shared database runs first. Then the tenants table is checked: every
 * dedicated company must name a binding this file has a database for, or the
 * run fails, so no company is left on a database nobody migrates.
 */
import { join } from "node:path";
import { Client } from "pg";
import { applyMigrations, migrationStatus } from "../db/migrate.ts";

const MIGRATIONS_DIR = join(import.meta.dirname, "..", "db", "migrations");
const PREFIX = "DATABASE_URL_";

const command = process.argv[2] ?? "up";
if (command !== "up" && command !== "status") {
  console.error(`Unknown command "${command}". Use "up" or "status".`);
  process.exit(1);
}

const shared = process.env.DATABASE_URL;
if (!shared) {
  console.error("DATABASE_URL is not set. Put the OWNER's direct connection string for the shared database in .env.step-07-dev (or .env.step-07).");
  process.exit(1);
}

// Binding name -> owner connection string, shared first.
const databases: [string, string][] = [["HYPERDRIVE", shared]];
for (const [key, value] of Object.entries(process.env).sort()) {
  if (!key.startsWith(`${PREFIX}HYPERDRIVE_`) || !value) continue;
  databases.push([key.slice(PREFIX.length), value]);
}

let failed = false;
for (const [binding, connectionString] of databases) {
  // Where we are about to write, without the password.
  const target = new URL(connectionString);
  console.log(`\n== ${binding}: ${target.host}${target.pathname}`);
  const client = new Client({ connectionString });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  try {
    await client.connect();
    if (command === "status") {
      for (const s of await migrationStatus(client, MIGRATIONS_DIR)) {
        console.log(`${s.version}_${s.name}.sql  ${s.appliedAt ? `applied ${s.appliedAt.toISOString()}` : "pending"}`);
      }
    } else {
      const applied = await applyMigrations(client, MIGRATIONS_DIR, (line) => console.log(line));
      console.log(applied.length === 0 ? "Nothing to apply: up to date." : `Applied ${applied.length} migration(s).`);
    }
    if (binding === "HYPERDRIVE") failed = (await checkTenantRoutes(client)) || failed;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    failed = true;
    // Stop at the first failure: the next database must not get ahead of this one.
    await client.end().catch(() => {});
    break;
  }
  await client.end();
}
if (failed) process.exitCode = 1;

/**
 * Every dedicated company's binding must have a database in this run. The
 * owner can read every company's row (Neon's owner has BYPASSRLS); this reads
 * only the bindings, never company data. Returns true if one is missing.
 */
async function checkTenantRoutes(client: Client): Promise<boolean> {
  const exists = await client.query("SELECT to_regclass('public.tenants') IS NOT NULL AS ok");
  if (!exists.rows[0]?.ok) return false; // 0007 hasn't run here yet (status only)
  const { rows } = await client.query<{ binding: string; companies: number }>(
    `SELECT database_binding AS binding, count(*)::int AS companies
     FROM public.tenants WHERE tier = 'dedicated' GROUP BY 1 ORDER BY 1`,
  );
  let missing = false;
  for (const { binding, companies } of rows) {
    const covered = databases.some(([name]) => name === binding);
    console.log(`tenants: ${companies} dedicated company(ies) on ${binding}${covered ? "" : "  <-- NO DATABASE in this env file"}`);
    if (!covered) missing = true;
  }
  if (missing) console.error(`Add ${PREFIX}<binding> for each missing binding, then run again.`);
  return missing;
}
