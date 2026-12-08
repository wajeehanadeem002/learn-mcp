/**
 * Loads one company's sales policies, one passage per rule, with an embedding
 * for each rule and for each of the company's product descriptions.
 *
 *   npm run embed -- --org <company ID> --policies alpha        step-09-dev branch (.env.step-09-dev)
 *   npm run embed:step -- --org <company ID> --policies beta    step-09 branch     (.env.step-09)
 *   add --embedder test to use the offline stand-in instead of bge-m3
 *
 * --policies names a folder in policies/: every .md file there is one
 * document, its file name is the document ID (discounts.md -> discounts).
 * Running it again replaces those documents (the version goes up by one, or
 * stays the same for a document that hasn't changed);
 * documents the company has that aren't in the folder are left alone.
 *
 * Where the data goes: the company's own database. The script reads the
 * company's row in the shared database's tenants table, the same row the
 * Worker's tenant router reads, and writes to DATABASE_URL for a shared-tier
 * company or DATABASE_URL_<binding> for a dedicated one. You never choose the
 * database by hand, so a dedicated company's policies can't land in the shared
 * database by mistake.
 *
 * Runs in Node as the database OWNER, like pg:seed, never in the Worker. It
 * takes the company ID as an argument because YOU run it; tools never do.
 * Everything is embedded first, then written in ONE transaction: all of it or
 * none, so a failed call to Workers AI leaves the old policies in place.
 */
import { parseArgs } from "node:util";
import { Client, type ClientBase } from "pg";
import { toSqlVector } from "../src/embeddings/vectors.ts";
import { replaceDocument } from "../src/sales/policy-write.ts";
import { embedTexts, type Embedder } from "./embeddings.ts";
import { LABEL, readPolicies } from "./policy-files.ts";

const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

const { values } = parseArgs({
  options: { org: { type: "string" }, policies: { type: "string" }, embedder: { type: "string", default: "workers-ai" } },
});
const orgId = values.org ?? "";
const label = values.policies ?? "";
const embedder = values.embedder as Embedder;
if (!ORG_ID.test(orgId) || !LABEL.test(label)) {
  console.error("Usage: npm run embed -- --org <company ID> --policies <folder in policies/, e.g. alpha> [--embedder test]");
  process.exit(1);
}
if (embedder !== "workers-ai" && embedder !== "test") {
  console.error('--embedder must be "workers-ai" (the default, bge-m3) or "test" (the offline stand-in).');
  process.exit(1);
}

try {
  // 1. Read and split every document first: a mistake in a file stops here,
  //    before anything is embedded or written.
  const documents = await readPolicies(label);

  // 2. Find the company's database, as the tenant router would.
  const target = await companyDatabase(orgId);
  console.log(`Company ${orgId}: ${target.binding} (${target.where})`);

  const client = new Client({ connectionString: target.url });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    // 3. The company's products, to embed their descriptions. A company with
    //    none was probably never seeded, or the ID has a typo: stop.
    const products = await asCompany(client, orgId, async () =>
      (await client.query<{ product_id: number; description: string }>(
        `SELECT product_id, description FROM public.products
         WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id`,
        [orgId],
      )).rows,
    );
    if (products.length === 0) {
      throw new Error(`Company ${orgId} has no products with a description in ${target.where}. Seed it first (npm run pg:seed -- --org ${orgId}), or check the ID.`);
    }

    // 4. Embed every rule and every description, in one list, with one model.
    const rules = documents.flatMap((d) => d.rules.map((r) => ({ documentId: d.documentId, ...r })));
    const texts = [...rules.map((r) => r.content), ...products.map((p) => p.description)];
    const { model, vectors } = await embedTexts(texts, embedder);
    console.log(`Embedded ${rules.length} rules and ${products.length} product descriptions with ${model}.`);

    // 5. Write it all in one transaction.
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      // The same write path as add_policy_document (src/sales/policy-write.ts).
      let start = 0;
      for (const doc of documents) {
        const docVectors = vectors.slice(start, start + doc.rules.length);
        start += doc.rules.length;
        const saved = await replaceDocument(client, orgId, { ...doc, vectors: docVectors, model, updatedBy: null });
        console.log(`  ${doc.documentId} (${doc.title}): ${saved.status}, version ${saved.version}, ${saved.passages} passages`);
      }
      for (const [j, product] of products.entries()) {
        await client.query(
          `UPDATE public.products SET description_embedding = $3::vector, description_model = $4
           WHERE org_id = $1 AND product_id = $2`,
          [orgId, product.product_id, toSqlVector(vectors[rules.length + j]!), model],
        );
      }
      console.log(`  products: ${products.length} descriptions embedded`);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  } finally {
    await client.end();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}

/** The company's database, from its tenants row in the shared database. */
async function companyDatabase(org: string): Promise<{ binding: string; url: string; where: string }> {
  const shared = process.env.DATABASE_URL;
  if (!shared) throw new Error("DATABASE_URL is not set. Put the OWNER's direct connection string in .env.step-09-dev (or .env.step-09).");
  const client = new Client({ connectionString: shared });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  let binding = "HYPERDRIVE";
  try {
    const row = await asCompany(client, org, async () =>
      (await client.query<{ tier: string; database_binding: string | null }>(
        "SELECT tier, database_binding FROM public.tenants WHERE org_id = $1",
        [org],
      )).rows[0],
    );
    if (row?.tier === "dedicated" && row.database_binding) binding = row.database_binding;
  } finally {
    await client.end();
  }
  const url = binding === "HYPERDRIVE" ? shared : process.env[`DATABASE_URL_${binding}`];
  if (!url) throw new Error(`Company ${org} is dedicated on ${binding}, but DATABASE_URL_${binding} is not set in this env file. Nothing was written.`);
  const parsed = new URL(url);
  return { binding, url, where: `${parsed.host}${parsed.pathname}` };
}

/** Runs `work` in a read-only transaction with the company set, like the Worker's forTenant. */
async function asCompany<T>(client: ClientBase, org: string, work: () => Promise<T>): Promise<T> {
  await client.query("BEGIN READ ONLY");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
    const result = await work();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}
