import type { ClientBase } from "pg";
import { z } from "zod";
import { toSqlVector } from "../embeddings/vectors.ts";
import type { PolicyDocument } from "./policy-text.ts";

/**
 * Replaces one policy document for a company: the ONE write path for policies,
 * used by add_policy_document (as sales_app, inside forTenant) and by
 * npm run embed (as the owner, with the company set). Imports carry .ts so the
 * Node script can load this file too.
 *
 * The caller runs it inside a transaction with the company set, so it is all
 * or nothing: a search running at the same moment sees the old version or the
 * new one, never half of each.
 *
 *   1. lock the document's row, so two admins replacing it take turns;
 *   2. if the title, the rules and the model are all the same as what's
 *      stored, change nothing (the call is idempotent: running it twice leaves
 *      the same rows and the same version);
 *   3. otherwise insert the document or bump its version, delete every old
 *      passage and insert the new ones, one statement each.
 */

export const ReplacedDocument = z.object({
  document_id: z.string().describe("The document's id, such as 'discounts'."),
  title: z.string().describe("The title read from the document's first line."),
  version: z.number().int().describe("The version now stored: 1 for a new document, one more each time it changes."),
  status: z.enum(["created", "replaced", "unchanged"]).describe("What happened to the stored document."),
  passages: z.number().int().describe("Rules now stored, one passage per rule."),
  previous_passages: z.number().int().describe("Rules the stored version had before this call. 0 for a new document."),
  lines: z.array(z.number().int()).describe("The line of each stored rule, for citations."),
  model: z.string().describe("The embeddings model the passages were embedded with."),
});
export type ReplacedDocument = z.infer<typeof ReplacedDocument>;

export type DocumentToStore = PolicyDocument & {
  documentId: string;
  /** One vector per rule, in the same order as `rules`. */
  vectors: number[][];
  model: string;
  /** The admin's user ID, or null when npm run embed loads it. */
  updatedBy: string | null;
};

export async function replaceDocument(client: ClientBase, orgId: string, doc: DocumentToStore): Promise<ReplacedDocument> {
  if (doc.vectors.length !== doc.rules.length) {
    throw new Error(`replaceDocument: ${doc.rules.length} rules but ${doc.vectors.length} vectors`);
  }

  // 1. Lock it (row-level security: only this company's row can be found).
  const current = await client.query<{ title: string; version: number }>(
    `SELECT title, version FROM public.policy_documents
     WHERE org_id = $1 AND document_id = $2
     FOR UPDATE`,
    [orgId, doc.documentId],
  );
  const old = current.rows[0];
  const stored = await client.query<{ line: number; content: string; embedding_model: string }>(
    `SELECT line, content, embedding_model FROM public.policy_passages
     WHERE org_id = $1 AND document_id = $2
     ORDER BY line`,
    [orgId, doc.documentId],
  );

  const result = (version: number, status: ReplacedDocument["status"]): ReplacedDocument => ({
    document_id: doc.documentId,
    title: doc.title,
    version,
    status,
    passages: doc.rules.length,
    previous_passages: stored.rows.length,
    lines: doc.rules.map((r) => r.line),
    model: doc.model,
  });

  // 2. The same document again: nothing to do.
  const same =
    old !== undefined &&
    old.title === doc.title &&
    stored.rows.length === doc.rules.length &&
    stored.rows.every((row, i) => row.line === doc.rules[i]!.line && row.content === doc.rules[i]!.content && row.embedding_model === doc.model);
  if (same) return result(old.version, "unchanged");

  // 3. Write the new version.
  const { rows } = await client.query<{ version: number }>(
    `INSERT INTO public.policy_documents (org_id, document_id, title, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, document_id)
     DO UPDATE SET title = EXCLUDED.title, version = public.policy_documents.version + 1,
                   updated_at = now(), updated_by = EXCLUDED.updated_by
     RETURNING version`,
    [orgId, doc.documentId, doc.title, doc.updatedBy],
  );
  await client.query("DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2", [orgId, doc.documentId]);
  // Every rule in one statement: up to 100 rows, one round trip.
  await client.query(
    `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
     SELECT $1, $2, r.line, r.content, r.embedding::vector, $3
     FROM unnest($4::int[], $5::text[], $6::text[]) AS r(line, content, embedding)`,
    [
      orgId,
      doc.documentId,
      doc.model,
      doc.rules.map((r) => r.line),
      doc.rules.map((r) => r.content),
      doc.vectors.map(toSqlVector),
    ],
  );
  return result(rows[0]!.version, old === undefined ? "created" : "replaced");
}
