/**
 * search_sales_policy and find_products, through /mcp as signed-in users.
 *
 * The test that matters most: one company's search never returns another
 * company's passage. Company B's rule is written to be CLOSER in meaning to
 * A's question than anything else B has, with B's marker in every line, so a
 * leak would come back at the top of A's results and be easy to see. Then the
 * same tables are attacked directly as the Worker's role, and the rest covers
 * citing, abstaining, and the replies when search isn't set up.
 *
 * Embeddings come from the offline stand-in (EMBEDDINGS=test), so no network.
 */
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db/client";
import { THRESHOLDS } from "../src/embeddings/thresholds";
import { TEST_MODEL } from "../src/embeddings/vectors";
import { migrateTestDatabase } from "./database";
import { connectToCompany, signUpAndGetToken, type SignedIn } from "./oauth";
import { callTool, errorText, structured, type RpcReply } from "./support/mcp";
import { withOwner } from "./support/owner";
import { A_DISCOUNTS, describeProduct, embedProducts, loadPolicy, setSku } from "./support/policies";
import { seedTestCompany } from "./support/seed";
import { B_ID, MARKER, twoCompanies, type Companies } from "./support/two-companies";

type Passage = { document_id: string; title: string; line: number; content: string; similarity: number };
type PolicyResult = { abstained: boolean; model: string; threshold: number; passages: Passage[]; message: string };
type ProductResult = { abstained: boolean; products: { product_id: number; name: string; description: string }[]; message: string };

const DISCOUNT_QUESTION = "Can I give a new customer a discount on their first order?";

/** B's discount policy: the same question, a different answer, B's marker everywhere. */
const B_DISCOUNTS = `# ${MARKER} Discounts
Owner: ${MARKER} owner

1. ${MARKER}: a salesperson may give a new customer up to 40% off their first order.
2. ${MARKER}: clearance items get a further 25% discount.
`;

let co: Companies;
let unloaded: SignedIn; // seeded sales data, but no policies and no product embeddings
let oldModel: SignedIn; // policies embedded by a model this server no longer uses

beforeAll(async () => {
  await migrateTestDatabase();
  [co, unloaded, oldModel] = await Promise.all([
    twoCompanies("Policy"),
    signUpAndGetToken("Policy Unloaded"),
    signUpAndGetToken("Policy Old Model"),
  ]);
  await Promise.all([seedTestCompany(unloaded.orgId), seedTestCompany(oldModel.orgId)]);

  await loadPolicy(co.a.orgId, "discounts", A_DISCOUNTS);
  await loadPolicy(co.b.orgId, "discounts", B_DISCOUNTS);
  await describeProduct(co.b.orgId, B_ID, `${MARKER} reading lamp for a desk, the best lamp for reading at a desk`);
  await Promise.all([embedProducts(co.a.orgId), embedProducts(co.b.orgId)]);
  await setSku(co.b.orgId, B_ID, "B-SECRET-9");
  await loadPolicy(oldModel.orgId, "discounts", A_DISCOUNTS, "shared", "retired-model-v0");
}, 120_000);

const ask = (user: SignedIn, question: string) => callTool(user.accessToken, "search_sales_policy", { question });
const find = (user: SignedIn, need: string, limit = 5) => callTool(user.accessToken, "find_products", { need, limit });

/** Nothing in the whole reply, text or structured, is B's. */
function noB(reply: RpcReply, what: string): void {
  const all = JSON.stringify(reply);
  expect(all, what).not.toContain(MARKER);
  expect(all, what).not.toContain("40%");
  expect(all, what).not.toContain(co.b.orgId);
}

describe("one company's search never returns another company's passage", () => {
  it("A's policy question gets A's rule, never B's closer-worded one, and B gets B's own", async () => {
    for (const question of [DISCOUNT_QUESTION, `${MARKER}: new customer 40% off first order`, "clearance discount"]) {
      noB(await ask(co.a, question), question);
    }
    const a = structured<PolicyResult>(await ask(co.a, DISCOUNT_QUESTION));
    expect(a.abstained).toBe(false);
    expect(a.passages[0]).toMatchObject({ document_id: "discounts", title: "Discounts", line: 4 });
    expect(a.passages[0]!.content).toContain("up to 15% off");

    // B's passages are really there and really searchable: the check above
    // wasn't against an empty company.
    const b = structured<PolicyResult>(await ask(co.b, DISCOUNT_QUESTION));
    expect(b.passages[0]!.content).toContain("up to 40% off");
    expect(JSON.stringify(b)).not.toContain("up to 15% off");
  });

  it("A's product search finds A's lamp, never B's lamp described in A's very words", async () => {
    const reply = await find(co.a, "the best lamp for reading at a desk");
    noB(reply, "find_products");
    expect(structured<ProductResult>(reply).products.map((p) => p.name)).toContain("Desk Lamp");
    const b = structured<ProductResult>(await find(co.b, "the best lamp for reading at a desk"));
    // B's own lamp is there for B (its demo Desk Lamp may rank above it, by name).
    expect(b.products.map((p) => p.product_id)).toContain(B_ID);
  });

  it.each([
    ["policy_documents", `INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'matrix', 'x')`],
    [
      "policy_passages",
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
       VALUES ($1, 'discounts', 99, 'x', array_fill(0.1, ARRAY[1024])::vector, 'x')`,
    ],
  ])("%s: as the Worker's role with A set, B's rows can't be read, added, changed, moved or deleted", async (table, insert) => {
    class RollBack extends Error {}
    const seen = await forTenant(
      { orgId: co.a.orgId, database: "HYPERDRIVE" },
      async (client) => {
        const count = async (sql: string, params: unknown[]) => (await client.query<{ n: number }>(sql, params)).rows[0]!.n;
        const attempt = async (sql: string, params: unknown[]) => {
          await client.query("SAVEPOINT attempt");
          try {
            const r = await client.query(sql, params);
            await client.query("RELEASE SAVEPOINT attempt");
            return { ok: true, rows: r.rowCount ?? 0 };
          } catch (error) {
            await client.query("ROLLBACK TO SAVEPOINT attempt");
            return { ok: false, code: (error as { code?: string }).code };
          }
        };
        const result = {
          own: await count(`SELECT count(*)::int AS n FROM ${table}`, []),
          askedForB: await count(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [co.b.orgId]),
          anyoneElse: await count(`SELECT count(*)::int AS n FROM ${table} WHERE org_id <> $1`, [co.a.orgId]),
          insertForB: await attempt(insert, [co.b.orgId]),
          updateB: await attempt(`UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [co.b.orgId]),
          moveAToB: await attempt(`UPDATE ${table} SET org_id = $1 WHERE org_id = $2`, [co.b.orgId, co.a.orgId]),
          deleteB: await attempt(`DELETE FROM ${table} WHERE org_id = $1`, [co.b.orgId]),
        };
        throw Object.assign(new RollBack(), { result });
      },
      { readOnly: false },
    ).catch((e: unknown) => {
      if (e instanceof RollBack) return (e as RollBack & { result: Record<string, unknown> }).result;
      throw e;
    });

    expect(seen.own).toBeGreaterThan(0); // A's own rows are there: the zeros below mean something
    expect(seen.askedForB).toBe(0);
    expect(seen.anyoneElse).toBe(0);
    // add_policy_document's grants (0010) let sales_app insert and delete, so
    // row-level security is what refuses B's rows: 42501 "new row violates
    // row-level security policy" for the insert, and 0 rows for the delete.
    // Changing org_id is never granted (42501 "permission denied").
    const refusedOrNothing = (r: unknown) => expect([{ ok: false, code: "42501" }, { ok: true, rows: 0 }]).toContainEqual(r);
    expect(seen.insertForB).toEqual({ ok: false, code: "42501" });
    refusedOrNothing(seen.updateB);
    expect(seen.moveAToB).toEqual({ ok: false, code: "42501" });
    refusedOrNothing(seen.deleteB);
  });
});

describe("search_sales_policy cites or abstains", () => {
  it("returns each rule with document, line and similarity, and the text cites it", async () => {
    const reply = await ask(co.a, "Do returning customers get a discount on big orders?");
    const result = structured<PolicyResult>(reply);
    expect(result).toMatchObject({ abstained: false, model: TEST_MODEL, threshold: THRESHOLDS[TEST_MODEL] });
    expect(result.passages.length).toBeGreaterThan(0);
    expect(result.passages.length).toBeLessThanOrEqual(3);
    for (const p of result.passages) expect(p.similarity).toBeGreaterThanOrEqual(result.threshold);
    // Nearest first.
    expect(result.passages.map((p) => p.similarity)).toEqual([...result.passages.map((p) => p.similarity)].sort((x, y) => y - x));
    const text = reply.result?.content?.[0]?.text ?? "";
    expect(text).toContain("Discounts, line 5");
    expect(text).toContain("cite each rule");
  });

  it("abstains on a question the policies don't cover: no passages, and says so", async () => {
    const result = structured<PolicyResult>(await ask(co.a, "What is the office wifi password?"));
    expect(result.abstained).toBe(true);
    expect(result.passages).toEqual([]);
    expect(result.message).toContain("policies don't cover it");
    expect(result.message).toContain("Don't answer from general knowledge");
  });

  it("abstains when the company has no policies loaded at all", async () => {
    const result = structured<PolicyResult>(await ask(unloaded, DISCOUNT_QUESTION));
    expect(result).toMatchObject({ abstained: true, passages: [] });
    expect(result.message).toContain("no sales policies loaded");
  });

  it("refuses to compare with policies embedded by another model, and says how to fix it", async () => {
    const text = errorText(await ask(oldModel, DISCOUNT_QUESTION));
    expect(text).toContain("embedded with retired-model-v0, not test-lexicon-v1");
    expect(text).toContain("npm run embed");
  });

  it.each([
    [{ question: "hi" }, "question is too short"],
    [{ question: "x".repeat(501) }, "at most 500 characters"],
    [{ question: DISCOUNT_QUESTION, org_id: "someone-else" }, "company always comes from the user's sign-in"],
  ])("rejects %j with a message that says how to fix it", async (args, hint) => {
    expect(errorText(await callTool(co.a.accessToken, "search_sales_policy", args))).toContain(hint);
  });
});

describe("find_products", () => {
  it("abstains when nothing in the catalog fits", async () => {
    const result = structured<ProductResult>(await find(co.a, "something for keeping vaccines cold"));
    expect(result).toMatchObject({ abstained: true, products: [] });
    expect(result.message).toContain("catalog has nothing that fits");
  });

  it("finds a product by its code, which search by meaning alone can't, and says how it matched", async () => {
    // In the top three, as the question set measures. (With the test embedder a
    // hash collision gives one unrelated description 0.14, which can tie with
    // the code match for first place; bge-m3 gives no description a score
    // above its threshold for a bare code.)
    const reply = await find(co.a, "Do we still sell CBL-HDMI-2M?", 3);
    const hdmi = structured<{ products: { name: string; sku: string; matched_by: string }[] }>(reply).products.find(
      (p) => p.sku === "CBL-HDMI-2M",
    );
    expect(hdmi).toMatchObject({ name: "HDMI Cable", matched_by: "words" });
    expect(reply.result?.content?.[0]?.text).toContain("sku CBL-HDMI-2M");
  });

  it("never finds another company's product by its code", async () => {
    // B's code really is searchable, for B.
    const b = structured<{ products: { product_id: number }[] }>(await find(co.b, "B-SECRET-9"));
    expect(b.products[0]?.product_id).toBe(B_ID);
    // For A, nothing of B's: not the product, not the code.
    const reply = await find(co.a, "B-SECRET-9");
    noB(reply, "find_products by B's code");
    expect(JSON.stringify(reply)).not.toContain("B-SECRET-9");
  });

  it("says search isn't set up when the company's descriptions have no embeddings", async () => {
    expect(errorText(await find(unloaded, "a reading lamp"))).toContain("haven't been embedded yet");
  });

  it("returns at most limit products, each with its id, price and the description it matched", async () => {
    const reply = await find(co.a, "cables for a laptop and a monitor", 2);
    const result = structured<ProductResult & { products: { list_price: string; similarity: number }[] }>(reply);
    expect(result.abstained).toBe(false);
    expect(result.products.length).toBeLessThanOrEqual(2);
    expect(result.products[0]).toMatchObject({ product_id: expect.any(Number), list_price: expect.stringMatching(/^\d+\.\d{2}$/) });
    expect(reply.result?.content?.[0]?.text).toContain("product_id");
  });
});

/** What the database holds for one document, read as the owner (no row-level security). */
async function stored(orgId: string, documentId: string) {
  return withOwner(async (db) => {
    const doc = await db.query<{ version: number; title: string; updated_by: string | null }>(
      "SELECT version, title, updated_by FROM policy_documents WHERE org_id = $1 AND document_id = $2",
      [orgId, documentId],
    );
    const rules = await db.query<{ line: number; content: string; embedding_model: string }>(
      "SELECT line, content, embedding_model FROM policy_passages WHERE org_id = $1 AND document_id = $2 ORDER BY line",
      [orgId, documentId],
    );
    return { document: doc.rows[0] ?? null, rules: rules.rows };
  });
}

const RETURNS_V1 = `# Returns
Owner: Sales manager

1. A customer may return an unopened item within 30 days for a full refund.
2. An opened item can be returned only if it is damaged,
   and the customer must report the damage within 7 days.
`;
const RETURNS_V2 = `# Returns
Owner: Sales manager

1. A customer may return an item within 14 days for store credit only.
`;

type Saved = { document_id: string; title: string; version: number; status: string; passages: number; previous_passages: number; lines: number[]; model: string };
const save = (token: string, document_id: string, text: string) => callTool(token, "add_policy_document", { document_id, text });

describe("add_policy_document", () => {
  it("adds a document as one passage per rule, which search then finds and cites", async () => {
    const saved = structured<Saved>(await save(co.a.accessToken, "returns", RETURNS_V1));
    expect(saved).toEqual({
      document_id: "returns", title: "Returns", version: 1, status: "created",
      passages: 2, previous_passages: 0, lines: [4, 5], model: TEST_MODEL,
    });
    // The indented line joined rule 2, which keeps its first line for the citation.
    const rows = await stored(co.a.orgId, "returns");
    expect(rows.document).toEqual({ version: 1, title: "Returns", updated_by: co.a.userId });
    expect(rows.rules.map((r) => r.line)).toEqual([4, 5]);
    expect(rows.rules[1]!.content).toContain("report the damage within 7 days");
    expect(rows.rules.every((r) => r.embedding_model === TEST_MODEL)).toBe(true);

    const reply = await ask(co.a, "Can a customer return an opened item that is damaged?");
    expect(structured<PolicyResult>(reply).passages[0]).toMatchObject({ document_id: "returns", line: 5 });
    expect(reply.result?.content?.[0]?.text).toContain("Returns, line 5");
  });

  it("sending the same text again changes nothing, not even the version", async () => {
    const saved = structured<Saved>(await save(co.a.accessToken, "returns", RETURNS_V1));
    expect(saved).toMatchObject({ status: "unchanged", version: 1, passages: 2 });
    expect((await stored(co.a.orgId, "returns")).document?.version).toBe(1);
  });

  it("replaces the previous version in one go: only the new rules remain, and search finds only them", async () => {
    const reply = await save(co.a.accessToken, "returns", RETURNS_V2);
    expect(structured<Saved>(reply)).toMatchObject({ status: "replaced", version: 2, passages: 1, previous_passages: 2, lines: [4] });
    expect(reply.result?.content?.[0]?.text).toContain("2 old rules were removed");

    const rows = await stored(co.a.orgId, "returns");
    expect(rows.document?.version).toBe(2);
    expect(rows.rules).toEqual([{ line: 4, content: "A customer may return an item within 14 days for store credit only.", embedding_model: TEST_MODEL }]);

    const search = JSON.stringify(await ask(co.a, "Can a customer return an unopened item within 30 days for a full refund?"));
    expect(search).not.toContain("30 days");
    expect(search).not.toContain("damaged");
  });

  it("refuses a member with a 403, and nothing is stored", async () => {
    const teammate = await signUpAndGetToken("Policy Teammate");
    await env.DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`)
      .bind(crypto.randomUUID(), co.a.orgId, teammate.userId, "member", new Date().toISOString())
      .run();
    const token = await connectToCompany(teammate, co.a.orgId);

    // A member may still search the company's policies, but not change them.
    expect(structured<PolicyResult>(await ask({ ...teammate, accessToken: token }, DISCOUNT_QUESTION)).abstained).toBe(false);
    const before = await stored(co.a.orgId, "returns");
    for (const [id, text] of [["returns", RETURNS_V1], ["member-doc", RETURNS_V1]] as const) {
      const message = errorText(await save(token, id, text));
      expect(message).toContain("403 Forbidden: only company admins can add or replace policy documents");
      expect(message).toContain("don't retry");
    }
    expect(await stored(co.a.orgId, "returns")).toEqual(before);
    expect((await stored(co.a.orgId, "member-doc")).document).toBeNull();
  }, 60_000);

  it.each([
    ["too large", "x".repeat(20_001), "text is too large: a document can be at most 20000 characters"],
    ["too many rules", `# Big\n\n${Array.from({ length: 101 }, (_, i) => `${i + 1}. Rule ${i + 1}.`).join("\n")}`, "the limit is 100"],
    ["a rule too long", `# Long\n\n1. ${"word ".repeat(250)}`, "the limit is 1000"],
    ["no rules", "# Empty\n\nJust a paragraph, no numbered rules.", "The document has no rules"],
    ["no title", "1. A rule with no title.", "The first line must be the title"],
  ])("refuses a document with %s, says how to fix it, and stores nothing", async (_, text, hint) => {
    const message = errorText(await save(co.a.accessToken, "refused", text));
    expect(message).toContain(hint);
    expect((await stored(co.a.orgId, "refused")).document).toBeNull();
  });

  it.each([
    [{ document_id: "Discounts!", text: RETURNS_V1 }, "document_id must be 1 to 40 lowercase letters"],
    [{ document_id: "returns", text: "" }, "text is empty"],
    [{ document_id: "returns", text: RETURNS_V1, org_id: "someone-else" }, "company always comes from the user's sign-in"],
  ])("rejects %j", async (args, hint) => {
    expect(errorText(await callTool(co.a.accessToken, "add_policy_document", args))).toContain(hint);
  });

  it("replacing A's 'discounts' never touches B's document of the same name", async () => {
    const bBefore = await stored(co.b.orgId, "discounts");
    const changed = `${A_DISCOUNTS}4. Any discount on an order over 2000.00 needs a manager's approval.\n`;
    const reply = await save(co.a.accessToken, "discounts", changed);
    expect(structured<Saved>(reply)).toMatchObject({ status: "replaced", passages: 4 });
    noB(reply, "add_policy_document");

    expect(await stored(co.b.orgId, "discounts")).toEqual(bBefore);
    const b = structured<PolicyResult>(await ask(co.b, DISCOUNT_QUESTION));
    expect(b.passages[0]!.content).toContain("up to 40% off");
    expect(JSON.stringify(b)).not.toContain("manager's approval");
  });
});
