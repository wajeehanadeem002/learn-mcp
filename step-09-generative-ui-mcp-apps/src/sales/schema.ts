import type { ClientBase } from "pg";
import { z } from "zod";

/**
 * The normalized sales design, read from Postgres's own catalog, so it always
 * matches the live database rather than what someone remembers.
 *
 * Only the five tables the business questions use are described, and no
 * sample rows are returned: the model needs the tables, columns, keys and
 * links to explain the design, and a small result keeps its answers sharp.
 * The design is the same for every company; the row counts are the caller's.
 */

export const SALES_TABLES = ["categories", "customers", "products", "orders", "order_items"] as const;

export const TableDescription = z.object({
  name: z.string(),
  description: z.string().nullable(),
  rowsInYourCompany: z.number().int(),
  columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
  primaryKey: z.string().describe("The PRIMARY KEY constraint, as Postgres prints it."),
  foreignKeys: z.array(z.string()).describe("Each FOREIGN KEY: which columns point at which table."),
  unique: z.array(z.string()),
  checks: z.array(z.string()).describe("CHECK rules every row must pass."),
});
export type TableDescription = z.infer<typeof TableDescription>;

type ColumnRow = { table_name: string; column_name: string; type: string; nullable: boolean };
type ConstraintRow = { table_name: string; kind: "p" | "f" | "u" | "c"; definition: string };
type TableRow = { table_name: string; description: string | null };

export async function describeSalesSchema(client: ClientBase, orgId: string): Promise<TableDescription[]> {
  const tables = [...SALES_TABLES];

  const tableRows = await client.query<TableRow>(
    `SELECT c.relname AS table_name, obj_description(c.oid, 'pg_class') AS description
     FROM pg_class AS c
     JOIN pg_namespace AS n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])`,
    [tables],
  );

  // A domain column (org_id is a tenant_id) shows the domain's name, which is
  // more telling than its base type, text.
  const columnRows = await client.query<ColumnRow>(
    `SELECT table_name::text, column_name::text,
            coalesce(domain_name, data_type)::text AS type,
            is_nullable = 'YES' AS nullable
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = ANY($1::text[])
     ORDER BY table_name, ordinal_position`,
    [tables],
  );

  // p = primary key, f = foreign key, u = unique, c = check. (NOT NULL is
  // already in the column list.)
  const constraintRows = await client.query<ConstraintRow>(
    `SELECT rel.relname AS table_name, con.contype::text AS kind, pg_get_constraintdef(con.oid) AS definition
     FROM pg_constraint AS con
     JOIN pg_class AS rel ON rel.oid = con.conrelid
     JOIN pg_namespace AS n ON n.oid = rel.relnamespace
     WHERE n.nspname = 'public' AND rel.relname = ANY($1::text[]) AND con.contype IN ('p', 'f', 'u', 'c')
     ORDER BY rel.relname, con.contype, con.conname`,
    [tables],
  );

  // Fixed table names, never built from input: one count per table, for the caller's company only.
  const counts = await client.query<Record<(typeof SALES_TABLES)[number], number>>(
    `SELECT (SELECT count(*)::int FROM categories  WHERE org_id = $1) AS categories,
            (SELECT count(*)::int FROM customers   WHERE org_id = $1) AS customers,
            (SELECT count(*)::int FROM products    WHERE org_id = $1) AS products,
            (SELECT count(*)::int FROM orders      WHERE org_id = $1) AS orders,
            (SELECT count(*)::int FROM order_items WHERE org_id = $1) AS order_items`,
    [orgId],
  );

  return SALES_TABLES.map((name) => {
    const constraints = constraintRows.rows.filter((c) => c.table_name === name);
    const of = (kind: ConstraintRow["kind"]) => constraints.filter((c) => c.kind === kind).map((c) => c.definition);
    return {
      name,
      description: tableRows.rows.find((t) => t.table_name === name)?.description ?? null,
      rowsInYourCompany: counts.rows[0]?.[name] ?? 0,
      columns: columnRows.rows
        .filter((c) => c.table_name === name)
        .map((c) => ({ name: c.column_name, type: c.type, nullable: c.nullable })),
      primaryKey: of("p")[0] ?? "",
      foreignKeys: of("f"),
      unique: of("u"),
      checks: of("c"),
    };
  });
}
