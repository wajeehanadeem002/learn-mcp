import { seedCompany } from "../../db/seed.ts";
import { withOwner } from "./owner";

/**
 * Copies the demo sales data into a test user's company, using the same
 * seedCompany as `npm run pg:seed`. It writes as the owner, like the script:
 * the Worker's own role, sales_app, may only insert orders.
 */
export async function seedTestCompany(orgId: string): Promise<void> {
  await withOwner((client) => seedCompany(client, orgId));
}
