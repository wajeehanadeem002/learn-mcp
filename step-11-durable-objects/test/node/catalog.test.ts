/**
 * What row-level security doesn't cover by itself (book lesson 19.10), read
 * from Postgres's own catalog on a fresh database built by the real
 * migrations. Each check names a way around the policies and proves this
 * database has none:
 *
 *   - a table with a company's rows but no policy, or one not FORCEd;
 *   - a policy that checks reads but lets any row be written (WITH CHECK true);
 *   - TRUNCATE, which ignores policies;
 *   - a SECURITY DEFINER function, which runs as its owner;
 *   - a view that isn't security_invoker, or a materialized view, which read
 *     the table as their owner, not as the caller.
 */
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  applyRealMigrations,
  connectorUrl,
  createTestDatabase,
  dropTestDatabase,
  newTestDatabaseName,
  testDatabaseUrl,
} from "../support/test-database.ts";

const name = newTestDatabaseName();
let owner: Client;
let app: Client;

/** The schemas our migrations create objects in; Postgres's own are left out. */
const OURS = "n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'";

beforeAll(async () => {
  await createTestDatabase(name);
  owner = new Client({ connectionString: testDatabaseUrl(name) });
  owner.on("error", (error) => console.error("Postgres connection error (catalog test, owner)", error));
  await owner.connect();
  await applyRealMigrations(owner);
  app = new Client({ connectionString: connectorUrl(name) });
  app.on("error", (error) => console.error("Postgres connection error (catalog test, sales_app)", error));
  await app.connect();
});

afterAll(async () => {
  await app?.end();
  await owner?.end();
  await dropTestDatabase(name);
});

/** Every table in our schemas with an org_id column: the company's rows. */
async function companyTables(): Promise<string[]> {
  const { rows } = await owner.query<{ t: string }>(
    `SELECT format('%I.%I', n.nspname, c.relname) AS t
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p') AND ${OURS}
       AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped)
     ORDER BY 1`,
  );
  return rows.map((r) => r.t);
}

describe("row-level security on every table that holds a company's rows", () => {
  it("finds the fourteen company tables", async () => {
    expect(await companyTables()).toEqual([
      "public.categories",
      "public.company_playbooks",
      "public.company_settings",
      "public.customers",
      "public.order_items",
      "public.orders",
      "public.policy_documents",
      "public.policy_passages",
      "public.products",
      "public.tenants",
      "staging.flat_sales",
      "staging.order_lines_1nf",
      "staging.order_lines_2nf",
      "staging.orders_2nf",
    ]);
  });

  it("enables and FORCEs it on each, with one policy for every role, reading and writing only the set company", async () => {
    for (const table of await companyTables()) {
      const { rows } = await owner.query<{
        enabled: boolean;
        forced: boolean;
        policies: { cmd: string; roles: string; permissive: string; qual: string | null; with_check: string | null }[];
      }>(
        `SELECT c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
                coalesce((SELECT json_agg(json_build_object(
                           'cmd', p.cmd, 'roles', p.roles::text, 'permissive', p.permissive,
                           'qual', p.qual, 'with_check', p.with_check))
                          FROM pg_policies p WHERE format('%I.%I', p.schemaname, p.tablename) = $1), '[]') AS policies
         FROM pg_class c WHERE c.oid = $1::regclass`,
        [table],
      );
      const { enabled, forced, policies } = rows[0]!;
      expect({ table, enabled, forced }).toEqual({ table, enabled: true, forced: true });
      expect(policies, table).toHaveLength(1);
      const [policy] = policies;
      expect(policy, table).toMatchObject({ cmd: "ALL", roles: "{public}", permissive: "PERMISSIVE" });
      expect(policy!.qual, table).toMatch(/org_id.* = current_setting\('app\.tenant_id'::text, true\)/);
      // The same rule for writes as for reads. WITH CHECK (true) would let a
      // query write a row for any company.
      expect(policy!.with_check, table).toBe(policy!.qual);
    }
  });

  it("fails closed: with no company set, the Worker's role sees no rows at all", async () => {
    const { rows: readable } = await owner.query<{ t: string }>(
      `SELECT t FROM unnest($1::text[]) AS t WHERE has_table_privilege('sales_app', t, 'SELECT')`,
      [await companyTables()],
    );
    expect(readable.length).toBeGreaterThan(0);
    // The migrations put no row in tenants or company_settings (no row means
    // the shared tier and the default settings), so give each one, the way
    // tenant:set-tier and update_company_settings would, so there is a row to hide.
    await owner.query("BEGIN");
    await owner.query("SELECT set_config('app.tenant_id', 'demo-stockroom', true)");
    await owner.query("INSERT INTO public.tenants (org_id, tier) VALUES ('demo-stockroom', 'shared') ON CONFLICT DO NOTHING");
    await owner.query(
      `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
       VALUES ('demo-stockroom', 'USD', 1, 0, 'catalog-test') ON CONFLICT DO NOTHING`,
    );
    // And a playbook (0013), the way update_company_playbook would write one.
    await owner.query(
      `INSERT INTO public.company_playbooks (org_id, monthly_sales_target, product_terms, sign_off_steps, updated_by)
       VALUES ('demo-stockroom', 1000, 'Catalog test terms', ARRAY['Catalog test step'], 'catalog-test') ON CONFLICT DO NOTHING`,
    );
    // The policy tables (0009) start empty too: one document and one rule.
    await owner.query(
      `INSERT INTO public.policy_documents (org_id, document_id, title)
       VALUES ('demo-stockroom', 'catalog-test', 'Catalog test') ON CONFLICT DO NOTHING`,
    );
    await owner.query(
      `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
       VALUES ('demo-stockroom', 'catalog-test', 5, 'A rule to hide.', array_fill(0.1, ARRAY[1024])::vector, 'catalog-test')
       ON CONFLICT DO NOTHING`,
    );
    await owner.query("COMMIT");
    for (const { t } of readable) {
      // The demo company's rows are there (the owner can count them)...
      const all = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`);
      expect(all.rows[0]!.n, t).toBeGreaterThan(0);
      // ...but a query with no company set sees none of them.
      const none = await app.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`);
      expect(none.rows[0]!.n, t).toBe(0);
    }
  });
});

describe("the ways around row-level security are closed", () => {
  it("lets neither the Worker's role nor the owner TRUNCATE a company table", async () => {
    const { rows } = await owner.query<{ t: string; who: string }>(
      `SELECT t, who FROM unnest($1::text[]) AS t, unnest(ARRAY['sales_app', current_user::text]) AS who
       WHERE has_table_privilege(who, t, 'TRUNCATE')`,
      [await companyTables()],
    );
    expect(rows).toEqual([]);
  });

  it("gives the Worker's role no TRUNCATE on any table at all", async () => {
    const { rows } = await owner.query(
      `SELECT format('%I.%I', n.nspname, c.relname) AS t
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p') AND ${OURS} AND has_table_privilege('sales_app', c.oid, 'TRUNCATE')`,
    );
    expect(rows).toEqual([]);
  });

  it("gives the Worker's role no SECURITY DEFINER function to call", async () => {
    const { rows } = await owner.query(
      `SELECT p.oid::regprocedure::text AS fn
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE ${OURS} AND p.prosecdef AND has_function_privilege('sales_app', p.oid, 'EXECUTE')`,
    );
    expect(rows).toEqual([]);
  });

  it("gives the Worker's role no view that runs as its owner, and no materialized view", async () => {
    const { rows } = await owner.query(
      `SELECT format('%I.%I', n.nspname, c.relname) AS view, c.relkind
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE ${OURS} AND has_table_privilege('sales_app', c.oid, 'SELECT')
         AND (c.relkind = 'm'
              OR (c.relkind = 'v' AND NOT coalesce(c.reloptions @> ARRAY['security_invoker=true'], false)))`,
    );
    expect(rows).toEqual([]);
  });
});
