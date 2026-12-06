import { env } from "cloudflare:workers";
import { Client } from "pg";

/**
 * A connection to this test run's database as the OWNER, for test helpers
 * only: seeding companies and checking what the migrations built. The Worker
 * never has this: it connects as sales_app through env.HYPERDRIVE.
 */
export async function withOwner<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const url = (env as unknown as { OWNER_DATABASE_URL: string }).OWNER_DATABASE_URL;
  const client = new Client({ connectionString: url });
  client.on("error", (error) => console.error("Postgres connection error (test owner)", error));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}
