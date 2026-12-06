/**
 * Copies the demo sales data into your own company.
 *
 *   npm run pg:seed -- --org <your company ID>        on step-06-dev (.env.step-06-dev)
 *   npm run pg:seed:step -- --org <your company ID>   on step-06 (.env.step-06)
 *
 * Find your company's ID in the D1 sign-in database (remote for the deployed
 * server, --local for `wrangler dev`):
 *   npx wrangler d1 execute learn-mcp-step-06-auth --remote --command "SELECT id, name, slug FROM organization"
 */
import { parseArgs } from "node:util";
import { Client } from "pg";
import { seedCompany } from "../db/seed.ts";

const { values } = parseArgs({ options: { org: { type: "string" } } });
if (!values.org) {
  console.error("Pass your company ID: npm run pg:seed -- --org <id>");
  process.exit(1);
}

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error("DATABASE_URL is not set. Put the OWNER's direct connection string in .env.step-06-dev (or .env.step-06). Never the sales_app one: it can't run migrations or seed.");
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
