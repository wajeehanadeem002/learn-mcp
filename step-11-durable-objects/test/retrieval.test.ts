/**
 * The retrieval gate (book lesson 19.16), in npm test: the twelve questions in
 * evals/retrieval.json, asked through the real tools with the test embedder,
 * fail the build if found-in-the-top-three or correct abstentions drops below
 * the floor in evals/baseline.json.
 *
 * It goes the way a user's question goes: each company's admin loads the real
 * policy files with add_policy_document (split into rules, embedded, stored),
 * then each question is asked through search_sales_policy by that company's
 * user, with the company from the token. So a change that splits documents
 * differently, moves a line, filters by the wrong company or shifts the
 * threshold shows up here as a lower number.
 *
 * The test embedder only matches words, so its scores are lower than bge-m3's
 * (7 of 10 found, against 10 of 10): the floor guards against getting WORSE.
 * npm run eval:retrieval measures the real model.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  Baseline, belowBaseline, parseProductQuestions, parseQuestionSet, productsBelowBaseline, report, score, scoreProducts,
  type Outcome, type ProductOutcome,
} from "../evals/score";
import baselineJson from "../evals/baseline.json?raw";
import productsJson from "../evals/products.json?raw";
import questionsJson from "../evals/retrieval.json?raw";
import alphaCredit from "../policies/alpha/credit-terms.md?raw";
import alphaDiscounts from "../policies/alpha/discounts.md?raw";
import alphaReturns from "../policies/alpha/returns.md?raw";
import betaCredit from "../policies/beta/credit-terms.md?raw";
import betaDiscounts from "../policies/beta/discounts.md?raw";
import betaReturns from "../policies/beta/returns.md?raw";
import { migrateTestDatabase } from "./database";
import { signUpAndGetToken, type SignedIn } from "./oauth";
import { callTool, structured } from "./support/mcp";
import { embedProducts } from "./support/policies";
import { seedTestCompany } from "./support/seed";

const POLICIES: Record<string, Record<string, string>> = {
  alpha: { "credit-terms": alphaCredit, discounts: alphaDiscounts, returns: alphaReturns },
  beta: { "credit-terms": betaCredit, discounts: betaDiscounts, returns: betaReturns },
};

type PolicyResult = {
  abstained: boolean;
  model: string;
  threshold: number;
  passages: { document_id: string; line: number; similarity: number }[];
};

const questions = parseQuestionSet(JSON.parse(questionsJson));
const productQuestions = parseProductQuestions(JSON.parse(productsJson));
const baseline = Baseline.parse(JSON.parse(baselineJson));
const users = new Map<string, SignedIn>();

beforeAll(async () => {
  await migrateTestDatabase();
  for (const company of Object.keys(POLICIES)) {
    // Each company signs up as its own admin, with its own company.
    const admin = await signUpAndGetToken(`Retrieval ${company}`);
    users.set(company, admin);
    for (const [document_id, text] of Object.entries(POLICIES[company]!)) {
      const saved = await callTool(admin.accessToken, "add_policy_document", { document_id, text });
      expect(saved.result?.isError, `${company}/${document_id}`).toBeFalsy();
    }
  }
  // The demo catalog, with its codes and embedded descriptions, for find_products.
  const alpha = users.get("alpha")!;
  await seedTestCompany(alpha.orgId);
  await embedProducts(alpha.orgId);
}, 120_000);

describe("the retrieval question set", () => {
  it("uses only companies with policy files, and has answerable and off-topic questions for each", () => {
    for (const company of new Set(questions.map((q) => q.company))) {
      expect(Object.keys(POLICIES), company).toContain(company);
      const mine = questions.filter((q) => q.company === company);
      expect(mine.filter((q) => q.expect === "abstain").length, company).toBeGreaterThan(0);
      expect(mine.filter((q) => q.expect !== "abstain").length, company).toBeGreaterThan(0);
    }
  });

  it("stays at or above the floor in evals/baseline.json", async () => {
    const outcomes: Outcome[] = [];
    let model = "";
    let threshold = 0;
    for (const question of questions) {
      const reply = await callTool(users.get(question.company)!.accessToken, "search_sales_policy", { question: question.question });
      const result = structured<PolicyResult>(reply);
      ({ model, threshold } = result);
      outcomes.push({ question, abstained: result.abstained, passages: result.passages });
    }

    const result = score(outcomes);
    // The table, so a failing run shows WHICH questions moved.
    console.log(report(outcomes, result, model, threshold));
    expect(belowBaseline(result, baseline[model], model)).toEqual([]);
  }, 120_000);

  it("find_products finds product codes and plain-words needs, and abstains on the off-topic one", async () => {
    // evals/products.json: the questions that showed hybrid search helps.
    const outcomes: ProductOutcome[] = [];
    let model = "";
    for (const question of productQuestions) {
      const reply = await callTool(users.get("alpha")!.accessToken, "find_products", { need: question.need, limit: 3 });
      const result = structured<{ abstained: boolean; model: string; products: { name: string }[] }>(reply);
      model = result.model;
      outcomes.push({ question, names: result.abstained ? [] : result.products.map((p) => p.name) });
    }
    const result = scoreProducts(outcomes);
    console.log(`find_products: codes ${result.codes.join("/")}, plain words ${result.meaning.join("/")}, abstentions ${result.abstentions.join("/")}`);
    expect(productsBelowBaseline(result, baseline[model])).toEqual([]);
  }, 120_000);
});
