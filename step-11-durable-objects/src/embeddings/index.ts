import { env } from "cloudflare:workers";
import { testEmbed } from "./test-embedder.ts";
import {
  checkTexts,
  checkVectors,
  EmbeddingError,
  inBatches,
  TEST_MODEL,
  WORKERS_AI_MODEL,
  type Embeddings,
} from "./vectors.ts";

export { DIMENSIONS, EmbeddingError, TEST_MODEL, toSqlVector, WORKERS_AI_MODEL, type EmbeddingModel, type Embeddings } from "./vectors.ts";

/**
 * Turns texts into embeddings, one vector of 1,024 numbers per text, in order.
 *
 * Which model is set by the EMBEDDINGS variable, never by a tool's input:
 *   "workers-ai"  bge-m3 on Workers AI, through the AI binding (wrangler.jsonc)
 *   "test"        the test-lexicon-v1 stand-in (vitest.config.ts), no network
 * Any other value, or none, throws. It never falls back to the stand-in: a
 * production search silently embedding questions with it would return nonsense.
 *
 * The question and the passages it is compared with MUST come from the same
 * model, so the result says which model made the vectors, and the passages
 * store that name (policy_passages.embedding_model).
 *
 * Lives outside src/tools and src/sales because it reads the Worker's env
 * (cloudflare:workers), which test/node/tier-blind.test.ts keeps out of there.
 */
export async function embed(texts: readonly string[]): Promise<Embeddings> {
  checkTexts(texts);
  const mode: string = env.EMBEDDINGS;
  if (mode === "test") {
    return { model: TEST_MODEL, vectors: checkVectors(texts.map(testEmbed), texts.length, TEST_MODEL) };
  }
  if (mode !== "workers-ai") {
    throw new EmbeddingError(`EMBEDDINGS is "${mode}". Set it to "workers-ai" (wrangler.jsonc) or "test" (the tests).`);
  }

  const vectors: number[][] = [];
  for (const batch of inBatches(texts)) {
    // bge-m3 answers { shape: [n, 1024], data: number[][], pooling } for a list
    // of texts (checked with a real call before writing this).
    const output = await env.AI.run(WORKERS_AI_MODEL, { text: [...batch] });
    const data = "data" in output ? output.data : undefined;
    vectors.push(...checkVectors(data, batch.length, WORKERS_AI_MODEL));
  }
  return { model: WORKERS_AI_MODEL, vectors };
}
