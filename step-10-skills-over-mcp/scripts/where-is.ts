/**
 * Shows where each company's data really is: its tier and binding from the
 * tenants table, and how many rows it has in EVERY tenant database. Read-only.
 *
 *   npm run tenant:where:step -- --org <company ID> [--org <another>]   step-10 branch (the deployed server)
 *   npm run tenant:where -- --org <company ID>                          step-09-dev branch
 *
 * To confirm which database a company's tool calls reached: run it, create an
 * order for that company in Claude or ChatGPT, run it again. The orders count
 * (and the newest order_ref) moves in that company's database and nowhere else.
 *
 * It connects as the OWNER from the env file (DATABASE_URL and each
 * DATABASE_URL_HYPERDRIVE_<NAME>), sets the company per transaction like the
 * Worker does, and prints counts and order numbers only, never customer data.
 */
import { parseArgs } from "node:util";
import { Client } from "pg";

const { values } = parseArgs({ options: { org: { type: "string", multiple: true } } });
const orgs = values.org ?? [];
if (orgs.length === 0 || orgs.some((o) => !/^[A-Za-z0-9_-]{1,64}$/.test(o))) {
  console.error("Pass one or more company IDs: --org <id> [--org <id>]");
  process.exit(1);
}
if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL (the shared database, as the owner) is not set in the env file.");
  process.exit(1);
}

const databases: [string, string][] = [["HYPERDRIVE", process.env.DATABASE_URL]];
for (const [key, value] of Object.entries(process.env).sort()) {
  if (key.startsWith("DATABASE_URL_HYPERDRIVE_") && value) databases.push([key.slice("DATABASE_URL_".length), value]);
}

async function withCompany<T>(connectionString: string, orgId: string, work: (c: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await work(client);
    await client.query("ROLLBACK");
    return result;
  } finally {
    await client.end();
  }
}

for (const orgId of orgs) {
  const route = await withCompany(databases[0]![1], orgId, async (c) => {
    const { rows } = await c.query<{ tier: string; database_binding: string | null }>(
      "SELECT tier, database_binding FROM public.tenants WHERE org_id = $1",
      [orgId],
    );
    return rows[0] ?? { tier: "shared", database_binding: null };
  });
  const expected = route.database_binding ?? "HYPERDRIVE";
  console.log(`\nCompany ${orgId}: ${route.tier} tier, routed to ${expected}`);

  for (const [binding, url] of databases) {
    const counts = await withCompany(url, orgId, async (c) => {
      const { rows } = await c.query<{ orders: number; customers: number; newest: string | null }>(
        `SELECT (SELECT count(*)::int FROM orders WHERE org_id = $1) AS orders,
                (SELECT count(*)::int FROM customers WHERE org_id = $1) AS customers,
                (SELECT max(order_ref) FROM orders WHERE org_id = $1) AS newest`,
        [orgId],
      );
      return rows[0]!;
    });
    const host = new URL(url);
    const mark = binding === expected ? "<- its queries go here" : counts.orders > 0 ? "!! rows here, but not routed here" : "";
    console.log(
      `  ${binding.padEnd(24)} ${host.pathname.slice(1).padEnd(22)} orders ${String(counts.orders).padStart(4)}, customers ${String(counts.customers).padStart(3)}, newest ${counts.newest ?? "-"}  ${mark}`,
    );
  }
}
