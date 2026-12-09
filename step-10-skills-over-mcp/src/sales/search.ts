/**
 * The decision every search by meaning makes after the nearest rows come back:
 * answer, abstain, or say the stored embeddings came from another model.
 *
 * Pure: rows and numbers in, a verdict out. Shared by search_sales_policy and
 * find_products, so both abstain by the same rule.
 */

/** The question, already embedded, and which model made it. */
export type QueryEmbedding = { model: string; vector: number[] };

export type Verdict<T> =
  /** At least one row is close enough: only those rows, nearest first. */
  | { kind: "found"; matches: T[] }
  /** The best row is below the threshold: return nothing. */
  | { kind: "abstain"; best: number }
  /** Nothing is stored for this company at all. */
  | { kind: "empty" }
  /** Rows exist, but none from this model: comparing across models is meaningless. */
  | { kind: "wrong_model"; stored: string[] };

/**
 * `nearest` are the company's rows from the question's model, nearest first.
 * `storedModels` are the models of every row the company has, any model.
 */
export function decide<T extends { similarity: number }>(nearest: T[], storedModels: string[], threshold: number): Verdict<T> {
  if (nearest.length === 0) return storedModels.length === 0 ? { kind: "empty" } : { kind: "wrong_model", stored: storedModels };
  const matches = nearest.filter((row) => row.similarity >= threshold);
  return matches.length > 0 ? { kind: "found", matches } : { kind: "abstain", best: nearest[0]!.similarity };
}

/** Similarities are shown to three places: more is noise, and it keeps replies small. */
export function round3(x: number): number {
  return Math.round(x * 1000) / 1000;
}
