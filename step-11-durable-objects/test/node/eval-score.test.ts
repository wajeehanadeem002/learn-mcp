/**
 * The scorer behind the retrieval gate. If it counted wrong, the gate could
 * pass while retrieval got worse, so it is tested on its own.
 */
import { describe, expect, it } from "vitest";
import { belowBaseline, parseQuestionSet, score, thresholdGap, type Outcome, type Question } from "../../evals/score.ts";

const answerable: Question = { id: "a", company: "alpha", question: "first order discount?", expect: { document_id: "discounts", line: 4 } };
const offTopic: Question = { id: "o", company: "alpha", question: "wifi password?", expect: "abstain" };
const products = { codes: 3, meaning: 3, abstentions: 1 };
const hit = (document_id: string, line: number, similarity: number) => ({ document_id, line, similarity });

describe("score", () => {
  it("counts a question found only when the expected line is among the passages RETURNED", () => {
    const outcomes: Outcome[] = [
      { question: answerable, abstained: false, passages: [hit("discounts", 5, 0.7), hit("discounts", 4, 0.6)] },
      // Right document, wrong line: not found.
      { question: { ...answerable, id: "b" }, abstained: false, passages: [hit("discounts", 5, 0.7)] },
      // The right line was nearest but the search abstained: not found.
      { question: { ...answerable, id: "c" }, abstained: true, passages: [], nearest: [hit("discounts", 4, 0.4)] },
      { question: offTopic, abstained: true, passages: [] },
      { question: { ...offTopic, id: "p" }, abstained: false, passages: [hit("returns", 4, 0.6)] },
    ];
    const result = score(outcomes);
    expect(result).toMatchObject({ foundInTop3: 1, answerable: 3, correctAbstentions: 1, offTopic: 2 });
    expect(result.failures.map((f) => f.split(":")[0])).toEqual(["b", "c", "p"]);
  });

  it("only looks at the top three", () => {
    const passages = [hit("x", 1, 0.9), hit("x", 2, 0.8), hit("x", 3, 0.7), hit("discounts", 4, 0.6)];
    expect(score([{ question: answerable, abstained: false, passages }]).foundInTop3).toBe(0);
  });
});

describe("belowBaseline", () => {
  const result = { foundInTop3: 9, answerable: 10, correctAbstentions: 1, offTopic: 2, failures: [] };
  it("names each number that dropped below its floor", () => {
    expect(belowBaseline(result, { foundInTop3: 10, correctAbstentions: 2, products }, "m")).toEqual([
      "found in the top three dropped to 9/10 (floor 10)",
      "correct abstentions dropped to 1/2 (floor 2)",
    ]);
    expect(belowBaseline(result, { foundInTop3: 9, correctAbstentions: 1, products }, "m")).toEqual([]);
  });
  it("fails when the model has no floor at all, rather than passing", () => {
    expect(belowBaseline(result, undefined, "new-model")).toHaveLength(1);
  });
});

describe("thresholdGap", () => {
  it("suggests the middle of the gap between off-topic and answerable best matches", () => {
    const gap = thresholdGap([
      { question: answerable, abstained: false, passages: [], nearest: [hit("discounts", 4, 0.62)] },
      { question: offTopic, abstained: true, passages: [], nearest: [hit("returns", 8, 0.48)] },
    ]);
    expect(gap).toEqual({ lowestAnswerable: { id: "a", similarity: 0.62 }, highestOffTopic: { id: "o", similarity: 0.48 }, suggestion: 0.55 });
  });
  it("suggests nothing when they overlap", () => {
    const gap = thresholdGap([
      { question: answerable, abstained: false, passages: [], nearest: [hit("discounts", 4, 0.5)] },
      { question: offTopic, abstained: true, passages: [], nearest: [hit("returns", 8, 0.6)] },
    ]);
    expect(gap.suggestion).toBeNull();
  });
});

describe("parseQuestionSet", () => {
  it("refuses a repeated id and an unknown field", () => {
    expect(() => parseQuestionSet([answerable, answerable])).toThrow("used twice");
    expect(() => parseQuestionSet([{ ...answerable, expected: "abstain" }])).toThrow();
  });
});
