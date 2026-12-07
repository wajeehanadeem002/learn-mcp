/**
 * Puts a company on a tier: the operator's switch for the tenant router.
 *
 *   npm run tenant:set-tier -- --org <company ID> --tier dedicated --binding HYPERDRIVE_ENTERPRISE
 *   npm run tenant:set-tier -- --org <company ID> --tier shared
 *   (tenant:set-tier:step does the same on the step-08 branch)
 *
 * It writes one row in public.tenants in the SHARED database, as the owner.
 * The router reads it on the company's next request, so no deploy is needed.
 * Moving a company's existing rows is a separate job (TENANCY.md, section 5):
 * run this after the data is in place, never before.
 *
 * It refuses a binding the env file has no database for, so every dedicated
 * database is one `npm run pg:migrate:all` keeps up to date.
 */
import { parseArgs } from "node:util";
import { Client } from "pg";

const { values } = parseArgs({
  options: { org: { type: "string" }, tier: { type: "string" }, binding: { type: "string" } },
});
const orgId = values.org ?? "";
const tier = values.tier ?? "";
const binding = tier === "dedicated" ? (values.binding ?? "") : null;

if (!/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) fail("Pass --org <company ID> (letters, digits, - and _).");
if (tier !== "shared" && tier !== "dedicated") fail('Pass --tier shared or --tier dedicated.');
if (tier === "shared" && values.binding) fail("A shared company has no --binding: it uses the shared database.");
if (binding !== null) {
  if (!/^HYPERDRIVE_[A-Z0-9_]{1,50}$/.test(binding)) fail("Pass --binding HYPERDRIVE_<NAME>, as declared in wrangler.jsonc.");
  if (!process.env[`DATABASE_URL_${binding}`]) {
    fail(`This env file has no DATABASE_URL_${binding}, so that database wouldn't be migrated. Add it first.`);
  }
}

const connectionString = process.env.DATABASE_URL;
if (!connectionString) fail("DATABASE_URL (the shared database, as the owner) is not set in the env file.");

const target = new URL(connectionString!);
console.log(`Shared database: ${target.host}${target.pathname}`);

const client = new Client({ connectionString });
client.on("error", (error) => console.error("Postgres connection error:", error.message));
try {
  await client.connect();
  await client.query("BEGIN");
  // The tenants table has row-level security like every company table: act as the company.
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  await client.query(
    `INSERT INTO public.tenants (org_id, tier, database_binding) VALUES ($1, $2, $3)
     ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding, updated_at = now()`,
    [orgId, tier, binding],
  );
  await client.query("COMMIT");
  console.log(`Company ${orgId} is now on the ${tier} tier${binding ? ` (${binding})` : ""}.`);
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end();
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
