/**
 * What every embedding must look like, wherever it was made.
 *
 * Shared by the Worker (src/embeddings/index.ts), the scripts that run in Node
 * (npm run embed) and the tests, so this file imports nothing: Node runs it by
 * stripping the types, and the Worker bundles it.
 */

/** bge-m3 returns 1,024 numbers per text; the database column is vector(1024). */
export const DIMENSIONS = 1024;

/** The real model, on Workers AI. */
export const WORKERS_AI_MODEL = "@cf/baai/bge-m3";

/** The stand-in for tests and CI (src/embeddings/test-embedder.ts). Not a model. */
export const TEST_MODEL = "test-lexicon-v1";

export type EmbeddingModel = typeof WORKERS_AI_MODEL | typeof TEST_MODEL;

/** Texts per call to Workers AI. Rules are short, so this stays far inside the model's limits. */
export const BATCH_SIZE = 50;

/** The longest text we embed. A rule is at most 1,000 characters, a question 500. */
export const MAX_TEXT_LENGTH = 2000;

export type Embeddings = { model: EmbeddingModel; vectors: number[][] };

export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

/** Refuses an empty list, a blank text or one too long, before anything is sent anywhere. */
export function checkTexts(texts: readonly string[]): void {
  if (texts.length === 0) throw new EmbeddingError("Nothing to embed: the list of texts is empty.");
  texts.forEach((text, i) => {
    if (text.trim() === "") throw new EmbeddingError(`Text ${i + 1} is blank.`);
    if (text.length > MAX_TEXT_LENGTH) {
      throw new EmbeddingError(`Text ${i + 1} is ${text.length} characters; the limit is ${MAX_TEXT_LENGTH}.`);
    }
  });
}

/**
 * Fails loudly unless there is exactly one vector per text and every vector
 * has exactly 1,024 finite numbers. A wrong-length vector would be refused by
 * the vector(1024) column anyway, but much later and far from the cause; a
 * NaN would make every distance NaN and the search silently useless.
 */
export function checkVectors(vectors: unknown, expected: number, model: string): number[][] {
  if (!Array.isArray(vectors)) throw new EmbeddingError(`${model} returned no list of embeddings.`);
  if (vectors.length !== expected) {
    throw new EmbeddingError(`${model} returned ${vectors.length} embeddings for ${expected} texts.`);
  }
  vectors.forEach((vector: unknown, i) => {
    if (!Array.isArray(vector) || vector.length !== DIMENSIONS) {
      const length = Array.isArray(vector) ? vector.length : typeof vector;
      throw new EmbeddingError(
        `${model} returned an embedding of ${length} numbers for text ${i + 1}; this server stores ${DIMENSIONS}. ` +
          "The question and the passages must come from the same model, with the same length.",
      );
    }
    if (!vector.every((x) => typeof x === "number" && Number.isFinite(x))) {
      throw new EmbeddingError(`${model} returned an embedding with a value that isn't a finite number, for text ${i + 1}.`);
    }
  });
  return vectors as number[][];
}

/** The text form Postgres reads with $n::vector, e.g. "[0.1,0.2,...]". */
export function toSqlVector(vector: readonly number[]): string {
  return `[${vector.join(",")}]`;
}

/** Splits a list into batches of BATCH_SIZE, keeping the order. */
export function inBatches<T>(items: readonly T[], size = BATCH_SIZE): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
  return batches;
}
