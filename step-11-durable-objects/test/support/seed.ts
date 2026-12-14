import { seedCompany } from "../../db/seed.ts";
import { type TestDatabase, withOwner } from "./owner";

/**
 * Copies the demo sales data into a test user's company, using the same
 * seedCompany as `npm run pg:seed`. It writes as the owner, like the script:
 * the Worker's own role, sales_app, may only insert orders. Pass "dedicated"
 * to seed the enterprise tier's own database instead of the shared one.
 */
export async function seedTestCompany(orgId: string, database: TestDatabase = "shared"): Promise<void> {
  await withOwner((client) => seedCompany(client, orgId), database);
}

/**
 * Puts a company on a tier, the way `npm run tenant:set-tier` does: one row
 * in the shared database's tenants table, written as the owner with the
 * company set.
 */
export async function setTier(orgId: string, tier: "shared" | "dedicated", binding: string | null = null): Promise<void> {
  await withOwner(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      await client.query(
        `INSERT INTO public.tenants (org_id, tier, database_binding) VALUES ($1, $2, $3)
         ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding, updated_at = now()`,
        [orgId, tier, binding],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
}
