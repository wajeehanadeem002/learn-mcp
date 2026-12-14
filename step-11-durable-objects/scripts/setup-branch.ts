/**
 * Sets up an EMPTY Neon branch for this step, when it can't be branched from
 * the previous step's (a new Neon project starts with nothing in it). Run the
 * three commands in this order, once:
 *
 *   npm run pg:setup:databases     creates stockroom_enterprise and adds its line to .env.step-11
 *   npm run pg:migrate:all:step    builds both databases from db/migrations/
 *   npm run pg:setup:connector     sets sales_app's password, checks the role, creates both Hyperdrive configs
 *
 * sales_app's password is random and is never printed or saved: only Hyperdrive
 * keeps it. `connector` therefore refuses to run once wrangler.jsonc has its
 * Hyperdrive IDs, because a new password would lock the existing configs out.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";

const STEP_DIR = join(import.meta.dirname, "..");
const ENV_FILE = join(STEP_DIR, ".env.step-11");
const WRANGLER_CONFIG = join(STEP_DIR, "wrangler.jsonc");
const ENTERPRISE_DATABASE = "stockroom_enterprise";
const ENTERPRISE_KEY = "DATABASE_URL_HYPERDRIVE_ENTERPRISE";

const shared = process.env.DATABASE_URL;
if (!shared) throw new Error("DATABASE_URL is not set. Put the OWNER's direct connection string in .env.step-11.");
if (new URL(shared).host.includes("-pooler")) throw new Error("Use Neon's DIRECT connection string, not the -pooler one.");

const command = process.argv[2];
if (command === "databases") await createDatabases(shared);
else if (command === "connector") await createConnector(shared);
else throw new Error('Pass "databases" or "connector".');

async function createDatabases(owner: string): Promise<void> {
  await withClient(owner, async (client) => {
    const { rowCount } = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [ENTERPRISE_DATABASE]);
    if (rowCount) console.log(`${ENTERPRISE_DATABASE} already exists.`);
    else {
      await client.query(`CREATE DATABASE ${ENTERPRISE_DATABASE}`);
      console.log(`Created ${ENTERPRISE_DATABASE}.`);
    }
  });

  const text = readFileSync(ENV_FILE, "utf8");
  if (new RegExp(`^${ENTERPRISE_KEY}=.`, "m").test(text)) {
    console.log(`${ENTERPRISE_KEY} is already in .env.step-11.`);
    return;
  }
  const newline = text.endsWith("\n") ? "" : "\n";
  writeFileSync(ENV_FILE, `${text}${newline}${ENTERPRISE_KEY}=${onDatabase(owner, ENTERPRISE_DATABASE)}\n`);
  console.log(`Added ${ENTERPRISE_KEY} to .env.step-11.`);
}

async function createConnector(owner: string): Promise<void> {
  const enterprise = process.env[ENTERPRISE_KEY];
  if (!enterprise) throw new Error(`${ENTERPRISE_KEY} is not set. Run npm run pg:setup:databases first.`);

  const configs = [
    { name: "learn-mcp-step-11", owner, placeholder: "REPLACE_WITH_STEP_11_HYPERDRIVE_ID" },
    { name: "learn-mcp-step-11-enterprise", owner: enterprise, placeholder: "REPLACE_WITH_STEP_11_ENTERPRISE_HYPERDRIVE_ID" },
  ];
  for (const { placeholder } of configs) {
    if (!readFileSync(WRANGLER_CONFIG, "utf8").includes(placeholder)) {
      throw new Error(`wrangler.jsonc has no ${placeholder}: Hyperdrive is already set up, and a new password would break it.`);
    }
  }

  // Hex, so it is safe inside the SQL literal (ALTER ROLE takes no parameters)
  // and inside a URL. The prefix satisfies rules that want mixed characters.
  const password = `Sa_${randomBytes(32).toString("hex")}`;
  await withClient(owner, (client) => client.query(`ALTER ROLE sales_app WITH PASSWORD '${password}'`));
  console.log("Set a new random password for sales_app.");

  // One role for the whole branch, so the same login must work on both.
  for (const config of configs) {
    await withClient(asSalesApp(config.owner, password), async (client) => {
      const { rows } = await client.query(
        `SELECT current_user AS "user", current_database() AS "database", rolsuper, rolbypassrls, rolcreatedb, rolcreaterole
         FROM pg_roles WHERE rolname = current_user`,
      );
      const role = rows[0];
      console.log("Logged in:", JSON.stringify(role));
      if (role.user !== "sales_app" || role.rolsuper || role.rolbypassrls) {
        throw new Error("sales_app could skip row-level security. Stopped before creating Hyperdrive.");
      }
      // With no company set, row-level security must hide every row.
      const orders = await client.query("SELECT count(*)::int AS n FROM public.orders");
      console.log(`Rows visible in orders with no company set: ${orders.rows[0].n}`);
      if (orders.rows[0].n !== 0) throw new Error("Row-level security is not hiding orders. Stopped.");
    });
  }

  for (const config of configs) {
    const id = createHyperdrive(config.name, asSalesApp(config.owner, password), password);
    writeFileSync(WRANGLER_CONFIG, readFileSync(WRANGLER_CONFIG, "utf8").replace(config.placeholder, id));
    console.log(`Created Hyperdrive ${config.name}: ${id}`);
  }
}

/** Runs wrangler from this folder, so it uses the account bound to it. Never prints the password. */
function createHyperdrive(name: string, connectionString: string, password: string): string {
  const wrangler = join(STEP_DIR, "node_modules", "wrangler", "bin", "wrangler.js");
  const result = spawnSync(
    process.execPath,
    [wrangler, "hyperdrive", "create", name, `--connection-string=${connectionString}`, "--caching-disabled"],
    { cwd: STEP_DIR, encoding: "utf8", env: { ...process.env, CI: "1" } },
  );
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.replaceAll(password, "<hidden>");
  const id = /\b[0-9a-f]{32}\b/.exec(output)?.[0];
  if (result.status !== 0 || !id) throw new Error(`Creating ${name} failed:\n${output}`);
  return id;
}

function onDatabase(connectionString: string, database: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.toString();
}

function asSalesApp(owner: string, password: string): string {
  const url = new URL(owner);
  url.username = "sales_app";
  url.password = password;
  return url.toString();
}

async function withClient(connectionString: string, run: (client: Client) => Promise<unknown>): Promise<void> {
  const client = new Client({ connectionString });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  try {
    await client.connect();
    await run(client);
  } finally {
    await client.end().catch(() => {});
  }
}
