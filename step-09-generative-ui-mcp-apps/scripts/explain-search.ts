/**
 * Shows, with EXPLAIN ANALYZE, how Postgres runs search_sales_policy's query,
 * and measures what passages cost to store (book lesson 19.14).
 *
 *   npm run explain:search                  10,000 synthetic passages for the "big" company
 *   npm run explain:search -- --rows 50000  more, to see where the plan changes
 *
 * Inside ONE transaction on your step-09-dev branch, then ROLLED BACK:
 *   1. a small company with the 15 real rules in policies/alpha (the size this
 *      step works at), and EXPLAIN of its search;
 *   2. a big company with --rows synthetic passages (random vectors), and
 *      EXPLAIN of its search, and the small company's again beside it;
 *   3. how much the table and its indexes grew per thousand passages.
 *
 * Vectors come from the offline test embedder (and random numbers for the
 * synthetic ones): a plan depends on row counts and indexes, not on what the
 * vectors mean, so this costs nothing on Workers AI.
 *
 * Runs as the database owner, like the other scripts, with the company set for
 * each search. Never in the Worker.
 */
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { Client } from "pg";
import { testEmbed } from "../src/embeddings/test-embedder.ts";
import { TEST_MODEL, toSqlVector } from "../src/embeddings/vectors.ts";
import { NEAREST_PASSAGES_SQL } from "../src/sales/policies.ts";
import { replaceDocument } from "../src/sales/policy-write.ts";
import { readPolicies } from "./policy-files.ts";

const { values } = parseArgs({ options: { rows: { type: "string", default: "10000" } } });
const rows = Number(values.rows);
if (!Number.isInteger(rows) || rows < 100 || rows > 100_000) {
  console.error("--rows must be a whole number from 100 to 100000.");
  process.exit(1);
}

const QUESTION = "Can I give a new customer a discount on their first order?";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set. Put the OWNER's direct connection string in .env.step-09-dev.");
  process.exit(1);
}
const client = new Client({ connectionString: url });
client.on("error", (error) => console.error("Postgres connection error:", error.message));
await client.connect();

/** EXPLAIN ANALYZE of the tool's own query, as `orgId`, the way the tool runs it. */
async function explain(label: string, orgId: string): Promise<void> {
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  await client.query("SET LOCAL hnsw.iterative_scan = strict_order");
  const { rows: plan } = await client.query<{ "QUERY PLAN": string }>(
    `EXPLAIN (ANALYZE, COSTS, BUFFERS OFF, SUMMARY ON) ${NEAREST_PASSAGES_SQL}`,
    [orgId, toSqlVector(testEmbed(QUESTION)), TEST_MODEL, 3],
  );
  console.log(`\n--- ${label} ---`);
  // The question's 1,024 numbers would fill the screen; the plan is what matters.
  for (const line of plan) console.log(line["QUERY PLAN"].replace(/'\[[^\]]*\]'::vector/g, "'[question, 1024 numbers]'::vector"));
}

const size = async () =>
  (await client.query<{ table: string; indexes: string; total: string }>(
    `SELECT pg_table_size('public.policy_passages')::text AS table,
            pg_indexes_size('public.policy_passages')::text AS indexes,
            pg_total_relation_size('public.policy_passages')::text AS total`,
  )).rows[0]!;

try {
  await client.query("BEGIN");
  const run = randomBytes(4).toString("hex");
  const small = `explain-small-${run}`;
  const big = `explain-big-${run}`;

  const indexes = await client.query<{ indexname: string; indexdef: string }>(
    "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'policy_passages' ORDER BY 1",
  );
  console.log("Indexes on policy_passages:");
  for (const i of indexes.rows) console.log(`  ${i.indexname}: ${i.indexdef.replace(/^CREATE (UNIQUE )?INDEX \S+ ON public\.policy_passages /, "")}`);

  // 1. The size this step works at: one company, 15 rules.
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [small]);
  for (const doc of await readPolicies("alpha")) {
    await replaceDocument(client, small, { ...doc, vectors: doc.rules.map((r) => testEmbed(r.content)), model: TEST_MODEL, updatedBy: null });
  }
  await client.query("ANALYZE public.policy_passages");
  await explain("Small company: 15 passages", small);

  // 2. A big company: synthetic passages with random vectors, made inside
  //    Postgres so nothing large crosses the network.
  const before = await size();
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [big]);
  await client.query("INSERT INTO public.policy_documents (org_id, document_id, title) VALUES ($1, 'bulk', 'Synthetic rules')", [big]);
  const started = Date.now();
  await client.query(
    `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
     SELECT $1, 'bulk', g, 'Synthetic rule number ' || g || ', about as long as a real one.',
            (SELECT array_agg(random()::real - 0.5) FROM generate_series(1, 1024) WHERE g > 0)::vector, $2
     FROM generate_series(1, $3::int) AS g`,
    [big, TEST_MODEL, rows],
  );
  const insertSeconds = (Date.now() - started) / 1000;
  await client.query("ANALYZE public.policy_passages");
  const after = await size();

  await explain(`Big company: ${rows.toLocaleString("en")} passages`, big);
  await explain(`Small company again, with ${rows.toLocaleString("en")} of the big company's rows in the same table`, small);

  // 3. Storage, per thousand passages.
  const per1000 = (key: "table" | "indexes" | "total") => ((Number(after[key]) - Number(before[key])) / rows) * 1000;
  const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  console.log(`\n--- Storage per 1,000 passages (measured on ${rows.toLocaleString("en")}) ---`);
  console.log(`  table (rows, vectors, text): ${mb(per1000("table"))}`);
  console.log(`  indexes (keys, and HNSW if present): ${mb(per1000("indexes"))}`);
  console.log(`  total: ${mb(per1000("total"))}`);
  console.log(`  inserting ${rows.toLocaleString("en")} passages took ${insertSeconds.toFixed(1)} s`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  // Nothing of this run stays in the database.
  await client.query("ROLLBACK").catch(() => {});
  await client.end();
}
