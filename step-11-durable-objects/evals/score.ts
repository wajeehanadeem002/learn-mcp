/**
 * Scores the retrieval question set (book lesson 19.16): one place that decides
 * what counts as "found" and what counts as "abstained", shared by
 * npm run eval:retrieval (the real model, from your machine) and
 * test/retrieval.test.ts (the test embedder, in npm test), so both count the
 * same way.
 *
 *   found in the top three   an answerable question whose expected document
 *                            and line is among the passages the search
 *                            RETURNED (after the threshold), out of all
 *                            answerable questions
 *   correct abstentions      an off-topic question the search abstained on,
 *                            out of all off-topic questions
 *
 * Both are measured on what the tool returns, after the threshold, because
 * that's what the model sees: a threshold set too high loses answers, one set
 * too low stops abstaining, and either shows up here.
 *
 * Pure: no database, no network. Imports carry .ts so Node can load it.
 */
import { z } from "zod";

export const TOP = 3;

const Citation = z.strictObject({
  document_id: z.string().regex(/^[a-z0-9-]{1,40}$/),
  line: z.number().int().positive(),
});

export const Question = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{1,60}$/),
  /** A folder in policies/: the company whose policies are searched. */
  company: z.string().regex(/^[a-z0-9-]{1,40}$/),
  question: z.string().min(3).max(500),
  /** The rule that answers it, or "abstain" when the policies don't cover it. */
  expect: z.union([Citation, z.literal("abstain")]),
});
export type Question = z.infer<typeof Question>;

export function parseQuestionSet(raw: unknown): Question[] {
  const questions = z.array(Question).min(1).parse(raw);
  const ids = new Set<string>();
  for (const q of questions) {
    if (ids.has(q.id)) throw new Error(`evals/retrieval.json: id "${q.id}" is used twice.`);
    ids.add(q.id);
  }
  return questions;
}

/** The lowest scores allowed, per embeddings model: the build fails below either. */
export const Baseline = z.record(
  z.string(),
  z.strictObject({
    foundInTop3: z.number().int().min(0),
    correctAbstentions: z.number().int().min(0),
    /** find_products (hybrid) on evals/products.json: found in the top three per kind, and abstentions. */
    products: z.strictObject({ codes: z.number().int().min(0), meaning: z.number().int().min(0), abstentions: z.number().int().min(0) }),
  }),
);
export type Baseline = z.infer<typeof Baseline>;

export type Hit = { document_id: string; line: number; similarity: number };

/** What happened to one question. */
export type Outcome = {
  question: Question;
  /** What the search returned, after the threshold. */
  abstained: boolean;
  passages: Hit[];
  /** The nearest passages BEFORE the threshold, when the caller has them (for tuning). */
  nearest?: Hit[];
};

export type Score = {
  foundInTop3: number;
  answerable: number;
  correctAbstentions: number;
  offTopic: number;
  /** The ids of the questions that failed, with why. */
  failures: string[];
};

const isExpected = (expect: Question["expect"], hit: Hit) =>
  expect !== "abstain" && hit.document_id === expect.document_id && hit.line === expect.line;

export function passed(outcome: Outcome): boolean {
  const { expect } = outcome.question;
  if (expect === "abstain") return outcome.abstained;
  return !outcome.abstained && outcome.passages.slice(0, TOP).some((hit) => isExpected(expect, hit));
}

export function score(outcomes: Outcome[]): Score {
  const result: Score = { foundInTop3: 0, answerable: 0, correctAbstentions: 0, offTopic: 0, failures: [] };
  for (const outcome of outcomes) {
    const { question } = outcome;
    const ok = passed(outcome);
    if (question.expect === "abstain") {
      result.offTopic++;
      if (ok) result.correctAbstentions++;
      else result.failures.push(`${question.id}: should abstain, but returned ${cite(outcome.passages[0])}`);
    } else {
      result.answerable++;
      if (ok) result.foundInTop3++;
      else {
        const why = outcome.abstained ? "abstained" : `returned ${outcome.passages.map(cite).join(", ")}`;
        result.failures.push(`${question.id}: expected ${question.expect.document_id} line ${question.expect.line}, but ${why}`);
      }
    }
  }
  return result;
}

/** Each way the score is worse than the floor for this model, in words. Empty means it passes. */
export function belowBaseline(result: Score, floor: Baseline[string] | undefined, model: string): string[] {
  if (!floor) return [`evals/baseline.json has no floor for ${model}: add one before relying on this gate.`];
  const problems: string[] = [];
  if (result.foundInTop3 < floor.foundInTop3) {
    problems.push(`found in the top three dropped to ${result.foundInTop3}/${result.answerable} (floor ${floor.foundInTop3})`);
  }
  if (result.correctAbstentions < floor.correctAbstentions) {
    problems.push(`correct abstentions dropped to ${result.correctAbstentions}/${result.offTopic} (floor ${floor.correctAbstentions})`);
  }
  return problems;
}

/**
 * Where to put the threshold, from the nearest passages BEFORE any threshold.
 * A search abstains when its best passage is below the threshold, so the
 * threshold has to sit above every off-topic question's best similarity and
 * below every answerable question's. The midpoint of that gap is the
 * suggestion; if the two overlap, no threshold gets both right.
 */
export function thresholdGap(outcomes: Outcome[]): {
  lowestAnswerable: { id: string; similarity: number } | null;
  highestOffTopic: { id: string; similarity: number } | null;
  suggestion: number | null;
} {
  let lowestAnswerable: { id: string; similarity: number } | null = null;
  let highestOffTopic: { id: string; similarity: number } | null = null;
  for (const { question, nearest } of outcomes) {
    const best = nearest?.[0]?.similarity;
    if (best === undefined) continue;
    if (question.expect === "abstain") {
      if (!highestOffTopic || best > highestOffTopic.similarity) highestOffTopic = { id: question.id, similarity: best };
    } else if (nearest!.slice(0, TOP).some((hit) => isExpected(question.expect, hit))) {
      // Only questions the ranking gets right: a threshold can't fix a wrong ranking.
      if (!lowestAnswerable || best < lowestAnswerable.similarity) lowestAnswerable = { id: question.id, similarity: best };
    }
  }
  const suggestion =
    lowestAnswerable && highestOffTopic && lowestAnswerable.similarity > highestOffTopic.similarity
      ? Math.round(((lowestAnswerable.similarity + highestOffTopic.similarity) / 2) * 100) / 100
      : null;
  return { lowestAnswerable, highestOffTopic, suggestion };
}

/** A plain-text table: one line per question, then the two numbers. */
export function report(outcomes: Outcome[], result: Score, model: string, threshold: number): string {
  const lines = [`Retrieval question set: ${outcomes.length} questions, model ${model}, threshold ${threshold}`, ""];
  for (const outcome of outcomes) {
    const { question } = outcome;
    const want = question.expect === "abstain" ? "abstain" : `${question.expect.document_id}:${question.expect.line}`;
    const shown = (outcome.nearest ?? outcome.passages)
      .slice(0, TOP)
      .map((hit) => `${isExpected(question.expect, hit) ? "*" : ""}${hit.document_id}:${hit.line} ${hit.similarity.toFixed(3)}`)
      .join("  ");
    const got = outcome.abstained ? "abstained" : "answered";
    lines.push(`${passed(outcome) ? "PASS" : "FAIL"}  ${question.id.padEnd(30)} want ${want.padEnd(15)} ${got.padEnd(9)}  ${shown}`);
  }
  lines.push(
    "",
    `Found in the top three: ${result.foundInTop3}/${result.answerable}`,
    `Correct abstentions:    ${result.correctAbstentions}/${result.offTopic}`,
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Products: search by meaning, by words, or both (evals/products.json)
// ---------------------------------------------------------------------------

export const ProductQuestion = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{1,60}$/),
  /** code: names a product code; meaning: describes a need in plain words; off-topic: nothing fits. */
  kind: z.enum(["code", "meaning", "off-topic"]),
  need: z.string().min(3).max(300),
  expect: z.union([z.strictObject({ product: z.string().min(1) }), z.literal("abstain")]),
});
export type ProductQuestion = z.infer<typeof ProductQuestion>;

export function parseProductQuestions(raw: unknown): ProductQuestion[] {
  const questions = z.array(ProductQuestion).min(1).parse(raw);
  if (new Set(questions.map((q) => q.id)).size !== questions.length) throw new Error("evals/products.json: an id is used twice.");
  for (const q of questions) {
    if ((q.kind === "off-topic") !== (q.expect === "abstain")) throw new Error(`evals/products.json: ${q.id}: only off-topic questions expect "abstain".`);
  }
  return questions;
}

/** One product question's result: the names returned, in order (empty = abstained). */
export type ProductOutcome = { question: ProductQuestion; names: string[] };

export type ProductScore = { codes: [number, number]; meaning: [number, number]; abstentions: [number, number] };

export function productPassed({ question, names }: ProductOutcome): boolean {
  return question.expect === "abstain" ? names.length === 0 : names.slice(0, TOP).includes(question.expect.product);
}

/** Found in the top three, per kind of question, as [passed, out of]. */
export function scoreProducts(outcomes: ProductOutcome[]): ProductScore {
  const result: ProductScore = { codes: [0, 0], meaning: [0, 0], abstentions: [0, 0] };
  for (const outcome of outcomes) {
    const bucket = outcome.question.kind === "code" ? result.codes : outcome.question.kind === "meaning" ? result.meaning : result.abstentions;
    bucket[1]++;
    if (productPassed(outcome)) bucket[0]++;
  }
  return result;
}

/** Each product number below its floor, in words. Empty means it passes. */
export function productsBelowBaseline(result: ProductScore, floor: Baseline[string] | undefined): string[] {
  if (!floor) return ["evals/baseline.json has no floor for this model."];
  const problems: string[] = [];
  for (const kind of ["codes", "meaning", "abstentions"] as const) {
    if (result[kind][0] < floor.products[kind]) {
      problems.push(`products ${kind} dropped to ${result[kind][0]}/${result[kind][1]} (floor ${floor.products[kind]})`);
    }
  }
  return problems;
}

function cite(hit: Hit | undefined): string {
  return hit ? `${hit.document_id} line ${hit.line} (${hit.similarity})` : "nothing";
}
