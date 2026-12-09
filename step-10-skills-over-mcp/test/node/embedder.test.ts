/**
 * The pieces of search by meaning that need no database and no network: the
 * offline stand-in embedder, the checks every embedding must pass, and the
 * splitter that turns a policy into one passage per rule.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { testEmbed, testTokens } from "../../src/embeddings/test-embedder.ts";
import { checkTexts, checkVectors, DIMENSIONS, EmbeddingError, inBatches, toSqlVector } from "../../src/embeddings/vectors.ts";
import { MAX_RULES, PolicyTextError, splitRules } from "../../src/sales/policy-text.ts";

const POLICIES = join(import.meta.dirname, "..", "..", "policies");

/** Cosine similarity, 1 - pgvector's <=>. Both vectors are length 1, so it's the dot product. */
function similarity(a: number[], b: number[]): number {
  return a.reduce((sum, x, i) => sum + x * b[i]!, 0);
}

describe("the test embedder (test-lexicon-v1)", () => {
  it("returns 1,024 finite numbers of length 1, the same every time", () => {
    const text = "Can I give a new customer 15% off?";
    const vector = testEmbed(text);
    expect(vector).toHaveLength(DIMENSIONS);
    expect(Math.hypot(...vector)).toBeCloseTo(1, 10);
    expect(testEmbed(text)).toEqual(vector);
  });

  it("maps synonyms to the policy's words, so the user's words still match", () => {
    expect(testTokens("Refunds for an opened box?")).toEqual(["return", "open", "box"]);
    expect(testTokens("Do we need a PO?")).toEqual(["need", "purchase", "order"]);
    const rule = testEmbed("Opened items can be returned within 14 days");
    expect(similarity(testEmbed("refund for opened items"), rule)).toBeGreaterThan(0.3);
  });

  it("puts unrelated texts far apart, and gives a text with no words a direction", () => {
    const rule = testEmbed("A salesperson may give a new customer up to 15% off their first order.");
    expect(similarity(testEmbed("What is the office wifi password?"), rule)).toBeLessThan(0.1);
    expect(Math.hypot(...testEmbed("the and of"))).toBeCloseTo(1, 10);
  });
});

describe("every embedding is checked before it is used", () => {
  const good = () => [new Array<number>(DIMENSIONS).fill(0.01)];

  it("accepts one vector of 1,024 finite numbers per text", () => {
    expect(checkVectors(good(), 1, "m")).toHaveLength(1);
  });

  it.each([
    ["a 768-number vector", [new Array<number>(768).fill(0.01)], 1, /768 numbers.*1024/],
    ["fewer vectors than texts", [new Array<number>(DIMENSIONS).fill(0.01)], 2, /1 embeddings for 2 texts/],
    ["a NaN", [[...new Array<number>(DIMENSIONS - 1).fill(0.01), Number.NaN]], 1, /finite number/],
    ["no list at all", undefined, 1, /no list/],
  ])("fails loudly on %s", (_, vectors, expected, message) => {
    expect(() => checkVectors(vectors, expected, "m")).toThrow(message);
    expect(() => checkVectors(vectors, expected, "m")).toThrow(EmbeddingError);
  });

  it("refuses empty input and blank texts before calling any model", () => {
    expect(() => checkTexts([])).toThrow(/empty/);
    expect(() => checkTexts(["ok", "  "])).toThrow(/Text 2 is blank/);
  });

  it("writes vectors the way Postgres reads them, and batches in order", () => {
    expect(toSqlVector([0.5, -1, 2])).toBe("[0.5,-1,2]");
    expect(inBatches([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });
});

describe("splitting a policy into one passage per rule", () => {
  it("keeps each rule's line number as it is in the file", () => {
    const doc = splitRules("# Discounts\nOwner: Sales\n\n1. First rule.\n2. Second rule\n   continues here.\n");
    expect(doc).toEqual({
      title: "Discounts",
      rules: [
        { line: 4, content: "First rule." },
        { line: 5, content: "Second rule continues here." },
      ],
    });
  });

  it.each([
    ["no title", "1. A rule.", /first line must be the title/],
    ["no rules", "# Title\nJust prose.", /no rules/],
    ["rules out of order", "# Title\n1. One.\n3. Three.", /rule 3, but rule 2 was expected/],
    ["a rule that is too long", `# Title\n1. ${"x".repeat(1001)}`, /line 2 is 1001 characters/],
    ["too many rules", `# Title\n${Array.from({ length: MAX_RULES + 1 }, (_, i) => `${i + 1}. Rule.`).join("\n")}`, /101 rules/],
    ["a document that is too large", `# Title\n1. ${"x".repeat(20_000)}`, /limit is 20000/],
  ])("refuses %s with a message that says how to fix it", (_, text, message) => {
    expect(() => splitRules(text)).toThrow(message);
    expect(() => splitRules(text)).toThrow(PolicyTextError);
  });

  it("splits every policy file in policies/, and each cited line really is that rule", () => {
    for (const company of readdirSync(POLICIES)) {
      for (const file of readdirSync(join(POLICIES, company))) {
        const text = readFileSync(join(POLICIES, company, file), "utf8");
        const lines = text.split("\n");
        const { rules } = splitRules(text);
        expect(rules.length, `${company}/${file}`).toBeGreaterThanOrEqual(5);
        rules.forEach((rule, i) => expect(lines[rule.line - 1], `${company}/${file}`).toBe(`${i + 1}. ${rule.content}`));
      }
    }
  });

  it("gives the two companies different new-customer discount limits", () => {
    const firstRule = (company: string) => splitRules(readFileSync(join(POLICIES, company, "discounts.md"), "utf8")).rules[0]!.content;
    expect(firstRule("alpha")).toContain("15%");
    expect(firstRule("beta")).toContain("10%");
  });
});
