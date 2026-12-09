/**
 * Copies the demo sales data into your own company.
 *
 *   npm run pg:seed -- --org <your company ID>        on step-09-dev (.env.step-10-dev)
 *   npm run pg:seed:step -- --org <your company ID>   on step-10 (.env.step-10)
 *
 * Find your company's ID in the D1 sign-in database (remote for the deployed
 * server, --local for `wrangler dev`):
 *   npx wrangler d1 execute learn-mcp-step-10-auth --remote --command "SELECT id, name, slug FROM organization"
 *
 * For a dedicated (enterprise) company, seed its own database instead of the
 * shared one, by naming its binding:
 *   npm run pg:seed -- --org <id> --database HYPERDRIVE_ENTERPRISE    (uses DATABASE_URL_HYPERDRIVE_ENTERPRISE)
 */
import { parseArgs } from "node:util";
import { Client } from "pg";
import { seedCompany } from "../db/seed.ts";

const { values } = parseArgs({ options: { org: { type: "string" }, database: { type: "string" } } });
if (!values.org) {
  console.error("Pass your company ID: npm run pg:seed -- --org <id>");
  process.exit(1);
}
if (values.database && !/^HYPERDRIVE_[A-Z0-9_]{1,50}$/.test(values.database)) {
  console.error("--database must be a dedicated binding name such as HYPERDRIVE_ENTERPRISE. Leave it out for the shared database.");
  process.exit(1);
}

const envKey = values.database ? `DATABASE_URL_${values.database}` : "DATABASE_URL";
const connectionString = process.env[envKey];
if (!connectionString) {
  console.error(`${envKey} is not set. Put the OWNER's direct connection string in .env.step-10-dev (or .env.step-10). Never the sales_app one: it can't run migrations or seed.`);
  process.exit(1);
}
const target = new URL(connectionString);
console.log(`Database: ${target.host}${target.pathname}`);

const client = new Client({ connectionString });
client.on("error", (error) => console.error("Postgres connection error:", error.message));

try {
  await client.connect();
  const { orgId, copied } = await seedCompany(client, values.org);
  console.log(`Copied the demo data into company ${orgId}:`);
  for (const [table, rows] of Object.entries(copied)) console.log(`  ${table}: ${rows} rows`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end();
}
