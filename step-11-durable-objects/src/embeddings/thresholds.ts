/**
 * The lowest similarity (1 - cosine distance) a search accepts as an answer,
 * per model. Below it, the search abstains instead of offering the closest
 * wrong passage (book lesson 19.15).
 *
 * Nearest-neighbour search ALWAYS returns something: ask about the office wifi
 * and it still finds the three least-bad policy rules. The threshold turns
 * "least bad" into "good enough, or nothing".
 *
 * Each model spreads its similarities differently, so each has its own value,
 * set from the retrieval question set (npm run eval:retrieval), never guessed:
 * the middle of the gap between the best match of the off-topic questions and
 * the best match of the answerable ones.
 *
 *   bge-m3           0.55. Measured 2026-12-07: off-topic questions' best
 *                    match at most 0.492, answerable questions' at least 0.614.
 *                    The starting value, 0.5, passed too, but only 0.008 above
 *                    an off-topic question. 0.6 also passed, 0.014 below an
 *                    answerable one. 0.55 leaves room on both sides.
 *   test-lexicon-v1  0.13. The stand-in only matches shared words, so
 *                    off-topic questions score 0 and questions in the user's
 *                    own words score low (the weakest right answer: 0.258).
 *
 * Twelve questions are a small sample: rerun the eval when policies change,
 * and move the value only with the numbers.
 */
import { TEST_MODEL, WORKERS_AI_MODEL, type EmbeddingModel } from "./vectors.ts";

export const THRESHOLDS: Record<EmbeddingModel, number> = {
  [WORKERS_AI_MODEL]: 0.55,
  [TEST_MODEL]: 0.13,
};
