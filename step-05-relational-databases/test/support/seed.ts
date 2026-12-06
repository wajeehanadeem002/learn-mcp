import { env } from "cloudflare:workers";
import { Client } from "pg";
import { seedCompany } from "../../db/seed.ts";

/**
 * Copies the demo sales data into a test user's company, using the same
 * seedCompany as `npm run pg:seed`. The Worker itself only reads, so the test
 * opens its own writable connection to this run's database.
 */
export async function seedTestCompany(orgId: string): Promise<void> {
  const client = new Client({ connectionString: env.DATABASE_URL });
  client.on("error", (error) => console.error("Postgres connection error (test seed)", error));
  await client.connect();
  try {
    await seedCompany(client, orgId);
  } finally {
    await client.end();
  }
}
