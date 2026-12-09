/**
 * Applies or lists the business database's migrations.
 *
 *   npm run pg:migrate        apply pending files to DATABASE_URL in .env.step-10-dev (the dev branch)
 *   npm run pg:status         list every file and whether it has run there
 *   npm run pg:migrate:step   apply pending files to DATABASE_URL in .env.step-10 (the step-10 branch)
 *
 * Node 24 runs this TypeScript file directly (it strips the types), and the
 * npm scripts load the connection string with Node's own --env-file flag, so
 * no extra tools are needed. Use Neon's DIRECT connection string (not the
 * "-pooler" one): the runner holds an advisory lock for the whole run, which
 * needs one real session.
 */
import { join } from "node:path";
import { Client } from "pg";
import { applyMigrations, migrationStatus } from "../db/migrate.ts";

const MIGRATIONS_DIR = join(import.meta.dirname, "..", "db", "migrations");

const command = process.argv[2] ?? "up";
if (command !== "up" && command !== "status") {
  console.error(`Unknown command "${command}". Use "up" or "status".`);
  process.exit(1);
}

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error("DATABASE_URL is not set. Put the OWNER's direct connection string in .env.step-10-dev (or .env.step-10). Never the sales_app one: it can't run migrations or seed.");
  process.exit(1);
}

// Say where we are about to write, without the password. Each Neon branch has
// its own endpoint (ep-...), so the host tells you which branch this is.
const target = new URL(connectionString);
console.log(`Database: ${target.host}${target.pathname}`);

const client = new Client({ connectionString });
// A dropped connection is reported here instead of crashing the process.
client.on("error", (error) => console.error("Postgres connection error:", error.message));

try {
  await client.connect();
  if (command === "status") {
    const states = await migrationStatus(client, MIGRATIONS_DIR);
    if (states.length === 0) console.log("No migration files in db/migrations/ yet.");
    for (const s of states) {
      const when = s.appliedAt ? `applied ${s.appliedAt.toISOString()}` : "pending";
      console.log(`${s.version}_${s.name}.sql  ${when}`);
    }
  } else {
    const applied = await applyMigrations(client, MIGRATIONS_DIR, (line) => console.log(line));
    console.log(applied.length === 0 ? "Nothing to apply: the database is up to date." : `Applied ${applied.length} migration(s).`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end();
}
