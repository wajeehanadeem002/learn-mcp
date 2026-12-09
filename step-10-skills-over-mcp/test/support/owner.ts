import { env } from "cloudflare:workers";
import { Client } from "pg";

/** Which of the test run's databases: the shared one, or the enterprise tier's own. */
export type TestDatabase = "shared" | "dedicated";

/**
 * A connection to one of this test run's databases as the OWNER, for test
 * helpers only: seeding companies and checking what the migrations built. The
 * Worker never has this: it connects as sales_app through its Hyperdrive
 * bindings.
 */
export async function withOwner<T>(work: (client: Client) => Promise<T>, database: TestDatabase = "shared"): Promise<T> {
  const urls = env as unknown as { OWNER_DATABASE_URL: string; OWNER_DEDICATED_DATABASE_URL: string };
  const url = database === "shared" ? urls.OWNER_DATABASE_URL : urls.OWNER_DEDICATED_DATABASE_URL;
  const client = new Client({ connectionString: url });
  client.on("error", (error) => console.error("Postgres connection error (test owner)", error));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}
