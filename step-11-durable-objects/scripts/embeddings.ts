/**
 * Embeddings for the scripts that run on your machine (npm run embed, and
 * later npm run eval:retrieval). The Worker uses the AI binding instead
 * (src/embeddings/index.ts); both check vectors with the same rules.
 *
 * Workers AI over its REST API needs two values, from the git-ignored
 * .env.workers-ai file (the npm scripts load it):
 *   CLOUDFLARE_ACCOUNT_ID   your account ID
 *   WORKERS_AI_API_TOKEN    an API token with Workers AI Read and Edit only
 * The token is deliberately NOT called CLOUDFLARE_API_TOKEN: Wrangler reads a
 * CLOUDFLARE_API_TOKEN it finds and would use it for deploys too. Neither value
 * is ever printed.
 */
import { testEmbed } from "../src/embeddings/test-embedder.ts";
import {
  checkTexts,
  checkVectors,
  EmbeddingError,
  inBatches,
  TEST_MODEL,
  WORKERS_AI_MODEL,
  type Embeddings,
} from "../src/embeddings/vectors.ts";

export type Embedder = "workers-ai" | "test";

export async function embedTexts(texts: readonly string[], embedder: Embedder): Promise<Embeddings> {
  checkTexts(texts);
  if (embedder === "test") {
    return { model: TEST_MODEL, vectors: checkVectors(texts.map(testEmbed), texts.length, TEST_MODEL) };
  }

  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.WORKERS_AI_API_TOKEN;
  if (!account || !token) {
    throw new EmbeddingError(
      "CLOUDFLARE_ACCOUNT_ID and WORKERS_AI_API_TOKEN must be set in .env.workers-ai (git-ignored). " +
        "Or pass --embedder test to load with the offline stand-in.",
    );
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/run/${WORKERS_AI_MODEL}`;

  const vectors: number[][] = [];
  for (const batch of inBatches(texts)) {
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text: batch }),
    });
    const body = (await response.json().catch(() => null)) as {
      success?: boolean;
      errors?: { code?: number; message?: string }[];
      result?: { data?: unknown };
    } | null;
    if (!response.ok || !body?.success) {
      // Cloudflare's error messages never contain the token, so they're safe to show.
      const reasons = (body?.errors ?? []).map((e) => `${e.code ?? "?"}: ${e.message ?? ""}`).join("; ");
      const hint =
        response.status === 401 || response.status === 403
          ? " Check that WORKERS_AI_API_TOKEN has Workers AI Read and Edit, for the account in CLOUDFLARE_ACCOUNT_ID."
          : "";
      throw new EmbeddingError(`Workers AI answered HTTP ${response.status}${reasons ? ` (${reasons})` : ""}.${hint}`);
    }
    vectors.push(...checkVectors(body.result?.data, batch.length, WORKERS_AI_MODEL));
  }
  return { model: WORKERS_AI_MODEL, vectors };
}
