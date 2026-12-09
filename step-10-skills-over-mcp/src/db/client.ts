import { Client } from "pg";
import { hyperdriveFor } from "../tenant/databases";
import type { TenantContext } from "../tenant/context";

/**
 * Runs `work` for ONE company, inside ONE transaction, then closes the
 * connection. Every tool reaches Neon through this function and nothing else:
 * it is the only place that opens a transaction or sets the company.
 *
 * The connection comes from the company's Hyperdrive binding, chosen by the
 * tenant router (src/tenant/router.ts): the shared HYPERDRIVE for a
 * shared-tier company, or the company's own for a dedicated one. Hyperdrive
 * keeps a pool of warm connections to Neon close to the database. Opening a `Client` here is
 * cheap: it connects to Hyperdrive, not to Neon. Still one Client per call,
 * never one shared across requests: a Worker can't reuse a connection from
 * another request, and nothing may stay in memory between requests.
 *
 * The company is set with set_config('app.tenant_id', $1, true). The `true`
 * means "for this transaction only" (book lesson 19.9). Hyperdrive hands the
 * same pooled connection to the next request, which may be another company;
 * a plain SET would still be in force for it. A transaction-local setting ends
 * at COMMIT or ROLLBACK, so it can't leak. The value is a parameter, never
 * pasted into the SQL.
 *
 * readOnly: true starts a READ ONLY transaction, so Postgres refuses any write
 * from a tool that should only read, even a buggy one.
 */
export async function forTenant<T>(
  // Whose rows the transaction may touch, and in which database. Tools pass
  // their whole tenant context from getTenant() and never look inside it.
  ctx: Pick<TenantContext, "orgId" | "database">,
  work: (client: Client) => Promise<T>,
  options: { readOnly: boolean },
): Promise<T> {
  // Locally, wrangler dev and the tests point each binding at the dev branch
  // (CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>, in .env).
  const client = new Client({ connectionString: hyperdriveFor(ctx.database).connectionString });

  // pg reports a connection that drops while idle as an "error" event. With no
  // listener, Node-style event emitters throw it, and it would surface as an
  // unhandled error that fails the whole request. Log it instead: the query
  // that was waiting on the connection still rejects, and the caller turns
  // that into an error the model can act on.
  client.on("error", (error) => {
    console.error("Postgres connection error", errorSummary(error));
  });

  try {
    await client.connect();
    await client.query(options.readOnly ? "BEGIN READ ONLY" : "BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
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
      console.error("Closing the Postgres connection failed", errorSummary(error));
    });
  }
}

/**
 * What to log about a database error: its code and the constraint or table it
 * names, never its message or detail. Postgres puts row values in those
 * ("Key (org_id, email)=(…) already exists"), and logs must not hold rows
 * (book lesson 19.10).
 */
export function errorSummary(error: unknown): Record<string, string | undefined> {
  if (typeof error !== "object" || error === null) return { kind: typeof error };
  const e = error as { name?: unknown; code?: unknown; constraint?: unknown; table?: unknown };
  const text = (v: unknown) => (typeof v === "string" ? v : undefined);
  return { name: text(e.name), code: text(e.code), constraint: text(e.constraint), table: text(e.table) };
}
