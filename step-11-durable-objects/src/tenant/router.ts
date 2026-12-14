import { forTenant } from "../db/client";
import { SHARED_DATABASE, hyperdriveFor } from "./databases";

/**
 * The tenant router: where a company's data lives (TENANCY.md, section 4).
 *
 *   shared     the shared Hyperdrive config, with the company set for each
 *              transaction and row-level security on every table (step 6)
 *   dedicated  the company's own Hyperdrive config, to its own Neon database,
 *              with the same migrations, policies and sales_app role
 *
 * The route is read once per request, from the tenants table in the shared
 * database, and goes into the tenant context. forTenant then opens the right
 * connection from it. Tools only ever pass the context along, so no tool knows
 * which tier it is using, and none needs to change when a company moves.
 */
export type TenantRoute = { tier: "shared" | "dedicated"; database: string };

const SHARED: TenantRoute = { tier: "shared", database: SHARED_DATABASE };

export async function routeFor(orgId: string): Promise<TenantRoute> {
  // Read as sales_app, with the company set: row-level security on the
  // tenants table shows this company's row and no other.
  const row = await forTenant(
    { orgId, database: SHARED_DATABASE },
    async (client) => {
      const { rows } = await client.query<{ tier: "shared" | "dedicated"; database_binding: string | null }>(
        "SELECT tier, database_binding FROM public.tenants WHERE org_id = $1",
        [orgId],
      );
      return rows[0];
    },
    { readOnly: true },
  );

  // No row: the company has never been moved, so it's on the shared tier.
  if (!row || row.tier === "shared") return SHARED;

  // A dedicated company whose binding this Worker doesn't have is refused
  // here, before any tool runs (hyperdriveFor throws); it never falls back to
  // the shared database.
  const database = row.database_binding ?? "";
  hyperdriveFor(database);
  return { tier: "dedicated", database };
}
