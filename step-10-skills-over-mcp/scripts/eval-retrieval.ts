/**
 * Runs the retrieval question sets and reports how well search finds things
 * (book lessons 19.14 and 19.16).
 *
 *   npm run eval:retrieval                          bge-m3 on Workers AI (.env.workers-ai)
 *   npm run eval:retrieval -- --embedder test       the offline stand-in
 *   npm run eval:retrieval -- --threshold 0.55      try a threshold before you set it
 *   npm run eval:retrieval -- --check               exit 1 if a number is below evals/baseline.json
 *
 * 1. Policies (evals/retrieval.json): found-in-the-top-three and correct
 *    abstentions, with search_sales_policy's own query and abstain rule, and
 *    where the threshold should go.
 * 2. Products (evals/products.json): search by meaning, search by words and
 *    the two merged, side by side, on product codes, needs in plain words and
 *    an off-topic need, so you can see whether search by words earns its place.
 *
 * How: inside ONE transaction on your step-09-dev branch (DATABASE_URL in
 * .env.step-10-dev), it loads each company's policies from policies/<company>/
 * under a throwaway company ID with add_policy_document's write path, embeds
 * the demo company's product descriptions, runs every question, then ROLLS
 * BACK, so nothing is left behind and your real companies are never touched.
 *
 * Runs in Node as the database owner, never in the Worker.
 */
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Client } from "pg";
import {
  Baseline, belowBaseline, parseProductQuestions, productsBelowBaseline, parseQuestionSet, productPassed, report, score, scoreProducts,
  thresholdGap, TOP, type Outcome, type ProductOutcome,
} from "../evals/score.ts";
import { THRESHOLDS } from "../src/embeddings/thresholds.ts";
import { toSqlVector } from "../src/embeddings/vectors.ts";
import { nearestPassages } from "../src/sales/policies.ts";
import { replaceDocument } from "../src/sales/policy-write.ts";
import { CANDIDATES, fuse, nearestProducts, productsByWords } from "../src/sales/products.ts";
import { decide } from "../src/sales/search.ts";
import { embedTexts, type Embedder } from "./embeddings.ts";
import { readPolicies } from "./policy-files.ts";

const EVALS = join(import.meta.dirname, "..", "evals");
const DEMO = "demo-stockroom";

const { values } = parseArgs({
  options: {
    embedder: { type: "string", default: "workers-ai" },
    threshold: { type: "string" },
    check: { type: "boolean", default: false },
  },
});
const embedder = values.embedder as Embedder;
if (embedder !== "workers-ai" && embedder !== "test") {
  console.error('--embedder must be "workers-ai" (the default, bge-m3) or "test" (the offline stand-in).');
  process.exit(1);
}
const override = values.threshold === undefined ? undefined : Number(values.threshold);
if (override !== undefined && !(override > 0 && override < 1)) {
  console.error("--threshold must be a number between 0 and 1, such as 0.55.");
  process.exit(1);
}

const readJson = async (file: string): Promise<unknown> => JSON.parse(await readFile(join(EVALS, file), "utf8"));

try {
  const questions = parseQuestionSet(await readJson("retrieval.json"));
  const productQuestions = parseProductQuestions(await readJson("products.json"));
  const baseline = Baseline.parse(await readJson("baseline.json"));
  const companies = [...new Set(questions.map((q) => q.company))];
  const documents = new Map(await Promise.all(companies.map(async (c) => [c, await readPolicies(c)] as const)));

  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set. Put the OWNER's direct connection string in .env.step-10-dev.");
  const client = new Client({ connectionString: url });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();

  const outcomes: Outcome[] = [];
  const productRuns: Record<"meaning" | "words" | "hybrid", ProductOutcome[]> = { meaning: [], words: [], hybrid: [] };
  let model: keyof typeof THRESHOLDS;
  let threshold: number;
  try {
    await client.query("BEGIN");

    // 1. The demo company's product descriptions, to embed.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [DEMO]);
    const products = (await client.query<{ product_id: number; description: string }>(
      "SELECT product_id, description FROM public.products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id",
      [DEMO],
    )).rows;

    // 2. ONE embeddings call for every rule, question, description and need:
    //    a few hundred tokens of Workers AI.
    const ruleTexts = [...documents.values()].flatMap((docs) => docs.flatMap((d) => d.rules.map((r) => r.content)));
    const texts = [...ruleTexts, ...questions.map((q) => q.question), ...products.map((p) => p.description), ...productQuestions.map((q) => q.need)];
    const embedded = await embedTexts(texts, embedder);
    model = embedded.model;
    threshold = override ?? THRESHOLDS[model];
    let next = 0;
    const take = (n: number) => embedded.vectors.slice(next, (next += n));
    const ruleVectors = take(ruleTexts.length);
    const questionVectors = take(questions.length);
    const productVectors = take(products.length);
    const needVectors = take(productQuestions.length);

    // 3. Policies: load each company's under a throwaway ID, as
    //    add_policy_document does, then ask each question as that company.
    const run = randomBytes(4).toString("hex");
    const orgIds = new Map(companies.map((c) => [c, `eval-${c}-${run}`]));
    let r = 0;
    for (const [company, docs] of documents) {
      const orgId = orgIds.get(company)!;
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      for (const doc of docs) {
        const vectors = ruleVectors.slice(r, (r += doc.rules.length));
        await replaceDocument(client, orgId, { ...doc, vectors, model, updatedBy: null });
      }
    }
    for (const [i, question] of questions.entries()) {
      const orgId = orgIds.get(question.company)!;
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const { nearest, storedModels } = await nearestPassages(client, orgId, { model, vector: questionVectors[i]! }, TOP);
      const verdict = decide(nearest, storedModels, threshold);
      outcomes.push({ question, abstained: verdict.kind !== "found", passages: verdict.kind === "found" ? verdict.matches : [], nearest });
    }

    // 4. Products: embed the demo catalog (rolled back with the rest), then
    //    run each need three ways.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [DEMO]);
    for (const [i, product] of products.entries()) {
      await client.query(
        "UPDATE public.products SET description_embedding = $3::vector, description_model = $4 WHERE org_id = $1 AND product_id = $2",
        [DEMO, product.product_id, toSqlVector(productVectors[i]!), model],
      );
    }
    for (const [i, question] of productQuestions.entries()) {
      const need = { model, vector: needVectors[i]! };
      const meaning = (await nearestProducts(client, DEMO, need, CANDIDATES)).nearest;
      const words = await productsByWords(client, DEMO, question.need, need, CANDIDATES);
      const aboveThreshold = meaning.filter((p) => p.similarity >= threshold);
      productRuns.meaning.push({ question, names: aboveThreshold.slice(0, TOP).map((p) => p.name) });
      productRuns.words.push({ question, names: words.slice(0, TOP).map((p) => p.name) });
      productRuns.hybrid.push({ question, names: fuse(meaning, words, threshold, TOP).map((p) => p.name) });
    }
  } finally {
    // 5. Nothing of this run stays in the database.
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }

  // Policies.
  const result = score(outcomes);
  console.log(report(outcomes, result, model, threshold));
  const gap = thresholdGap(outcomes);
  console.log("\nWhere the threshold can go (best similarity of each question, before any threshold):");
  console.log(`  lowest answerable question:  ${gap.lowestAnswerable ? `${gap.lowestAnswerable.similarity} (${gap.lowestAnswerable.id})` : "none found"}`);
  console.log(`  highest off-topic question:  ${gap.highestOffTopic ? `${gap.highestOffTopic.similarity} (${gap.highestOffTopic.id})` : "none"}`);
  console.log(
    gap.suggestion === null
      ? "  They overlap: no single threshold answers every answerable question and abstains on every off-topic one."
      : `  Suggested threshold: ${gap.suggestion}, the middle of the gap. The current one for ${model} is ${THRESHOLDS[model]}.`,
  );
  if (result.failures.length > 0) console.log(`\nFailures:\n  ${result.failures.join("\n  ")}`);

  // Products, three ways.
  console.log(`\nProducts (evals/products.json): search by meaning, by words, and both merged (threshold ${threshold})\n`);
  for (const [i, question] of productQuestions.entries()) {
    const want = question.expect === "abstain" ? "abstain" : question.expect.product;
    console.log(`  ${question.id.padEnd(20)} want ${want}`);
    for (const method of ["meaning", "words", "hybrid"] as const) {
      const outcome = productRuns[method][i]!;
      console.log(`    ${productPassed(outcome) ? "PASS" : "FAIL"} ${method.padEnd(8)} ${outcome.names.length ? outcome.names.join(", ") : "(abstained)"}`);
    }
  }
  console.log("\n  method    codes  plain words  abstentions");
  for (const method of ["meaning", "words", "hybrid"] as const) {
    const s = scoreProducts(productRuns[method]);
    console.log(`  ${method.padEnd(8)}  ${s.codes.join("/").padEnd(5)}  ${s.meaning.join("/").padEnd(11)}  ${s.abstentions.join("/")}`);
  }

  if (values.check) {
    const problems = [
      ...belowBaseline(result, baseline[model], model),
      ...productsBelowBaseline(scoreProducts(productRuns.hybrid), baseline[model]),
    ];
    if (problems.length > 0) {
      console.error(`\nBelow the baseline in evals/baseline.json: ${problems.join("; ")}.`);
      process.exitCode = 1;
    } else {
      console.log("\nAt or above the baseline in evals/baseline.json.");
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
