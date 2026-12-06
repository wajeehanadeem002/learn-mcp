import { env } from "cloudflare:workers";
import { Client } from "pg";

/**
 * Runs `work` against Neon inside a READ ONLY transaction, then closes the
 * connection.
 *
 * One Client per call, never one shared across requests: a Worker can't reuse
 * a connection (or any I/O object) from another request, and nothing may stay
 * in memory between requests. Opening a connection to Neon on every call is
 * slow, which is what Hyperdrive fixes in step 6 by pooling connections; then
 * only the connection string here changes.
 *
 * READ ONLY: every tool in this step only reads, and in this step the Worker
 * connects as the branch owner (step 6 adds a restricted role). Postgres
 * itself refuses any INSERT, UPDATE, DELETE or DDL in a read-only
 * transaction, so even a buggy query can't change data.
 */
export async function withReadOnly<T>(work: (client: Client) => Promise<T>): Promise<T> {
  // DATABASE_URL is a secret: `wrangler secret put DATABASE_URL` when deployed,
  // .dev.vars for `wrangler dev`, and the test run's own database in tests.
  const client = new Client({ connectionString: env.DATABASE_URL });

  // pg reports a connection that drops while idle as an "error" event. With no
  // listener, Node-style event emitters throw it, and it would surface as an
  // unhandled error that fails the whole request. Log it instead: the query
  // that was waiting on the connection still rejects, and the caller turns
  // that into an error the model can act on.
  client.on("error", (error) => {
    console.error("Postgres connection error", error);
  });

  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    try {
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      // Best effort: if the connection is gone, ROLLBACK fails too, and the
      // original error is the one worth reporting.
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  } finally {
    await client.end().catch((error: unknown) => {
      console.error("Closing the Postgres connection failed", error);
    });
  }
}
