import { testEmbed } from "../../src/embeddings/test-embedder";
import { TEST_MODEL, toSqlVector } from "../../src/embeddings/vectors";
import { splitRules } from "../../src/sales/policy-text";
import { withOwner, type TestDatabase } from "./owner";

/**
 * Test helpers that load search data the way npm run embed does, as the
 * owner with the company set, but with the offline stand-in embedder, so
 * tests never call Workers AI.
 */

/** Loads one policy document for a company, one passage per rule. `model` lets a test fake an old model's rows. */
export async function loadPolicy(
  orgId: string,
  documentId: string,
  markdown: string,
  database: TestDatabase = "shared",
  model: string = TEST_MODEL,
): Promise<void> {
  const { title, rules } = splitRules(markdown);
  await withOwner(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await db.query(
      `INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, $2, $3)
       ON CONFLICT (org_id, document_id) DO UPDATE SET title = EXCLUDED.title, version = policy_documents.version + 1`,
      [orgId, documentId, title],
    );
    await db.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [orgId, documentId]);
    for (const rule of rules) {
      await db.query(
        `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
         VALUES ($1, $2, $3, $4, $5::vector, $6)`,
        [orgId, documentId, rule.line, rule.content, toSqlVector(testEmbed(rule.content)), model],
      );
    }
    await db.query("COMMIT");
  }, database);
}

/** Embeds every product description a company has, with the stand-in. */
export async function embedProducts(orgId: string, database: TestDatabase = "shared"): Promise<number> {
  return withOwner(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const { rows } = await db.query<{ product_id: number; description: string }>(
      "SELECT product_id, description FROM products WHERE org_id = $1 AND description IS NOT NULL",
      [orgId],
    );
    for (const p of rows) {
      await db.query(
        "UPDATE products SET description_embedding = $3::vector, description_model = $4 WHERE org_id = $1 AND product_id = $2",
        [orgId, p.product_id, toSqlVector(testEmbed(p.description)), TEST_MODEL],
      );
    }
    await db.query("COMMIT");
    return rows.length;
  }, database);
}

/** Gives one product a description, as the owner (test companies' marker products have none). */
export async function describeProduct(orgId: string, productId: number, description: string, database: TestDatabase = "shared"): Promise<void> {
  await withOwner(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await db.query("UPDATE products SET description = $3 WHERE org_id = $1 AND product_id = $2", [orgId, productId, description]);
    await db.query("COMMIT");
  }, database);
}

/** Gives one product a code (sku), as the owner (test companies' marker products have none). */
export async function setSku(orgId: string, productId: number, sku: string, database: TestDatabase = "shared"): Promise<void> {
  await withOwner(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await db.query("UPDATE products SET sku = $3 WHERE org_id = $1 AND product_id = $2", [orgId, productId, sku]);
    await db.query("COMMIT");
  }, database);
}

/** A's discount policy in the tests: up to 15% for a new customer. */
export const A_DISCOUNTS = `# Discounts
Owner: Sales manager

1. A salesperson may give a new customer up to 15% off their first order.
2. A returning customer may get up to 10% off any order over 500.00.
3. Items marked as clearance are never discounted further.
`;
