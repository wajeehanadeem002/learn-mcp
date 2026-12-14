import type { ClientBase } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db/client";
import { compareDesigns, COMPARISONS } from "../src/sales/compare";
import { createOrder, NotFoundInCompany, orderFromDraft } from "../src/sales/create-order";
import { viewDraft } from "../src/sales/draft-view";
import { listOrders } from "../src/sales/orders";
import { orderOptions } from "../src/sales/order-options";
import { answerQuestion, QUESTION_NAMES } from "../src/sales/questions";
import { describeSalesSchema } from "../src/sales/schema";
import { GROUP_BY, salesSummary } from "../src/sales/summary";
import { nearestPassages } from "../src/sales/policies";
import { nearestProducts, productsByWords } from "../src/sales/products";
import { testEmbed } from "../src/embeddings/test-embedder";
import { TEST_MODEL } from "../src/embeddings/vectors";
import { migrateTestDatabase } from "./database";
import { withOwner } from "./support/owner";
import { A_DISCOUNTS, embedProducts, loadPolicy, setSku } from "./support/policies";
import { B_ID, twoCompanies, type Companies } from "./support/two-companies";

/**
 * The check the data matrix can't do: does each query keep to the caller's
 * company BY ITSELF, without row-level security's help?
 *
 * A query that forgets `org_id = $1` still looks right through the Worker:
 * row-level security hides the other companies' rows, so the matrix sees
 * nothing wrong. But the query is now one policy mistake away from a leak, and
 * the code no longer says what it means.
 *
 * So every query the tools use runs twice for company A:
 *   as the Worker:  sales_app, inside forTenant, with row-level security;
 *   as the owner:   a role that BYPASSES row-level security (Neon's owner
 *                   has BYPASSRLS), where only the query's own filters apply.
 * The answers must be identical. A query without its org_id filter gives the
 * owner company B's rows too (and every other test company's), and fails here.
 */
let co: Companies;
beforeAll(async () => {
  await migrateTestDatabase();
  co = await twoCompanies("Scope");
  // Search by meaning: both companies have passages and product embeddings,
  // B's very close to A's questions, so a query without its org_id filter
  // would return B's rows to the owner.
  await loadPolicy(co.a.orgId, "discounts", A_DISCOUNTS);
  await loadPolicy(co.b.orgId, "discounts", A_DISCOUNTS.replace("15%", "40%"));
  // A model only B has: a missing org_id filter would list it to A.
  await loadPolicy(co.b.orgId, "returns", "# Returns\n\n1. B's only returns rule.", "shared", "b-only-model");
  await Promise.all([embedProducts(co.a.orgId), embedProducts(co.b.orgId)]);
  // A code only B has: a words search without its org_id filter would find it for A.
  await setSku(co.b.orgId, B_ID, "B-PRIVATE-1");
});

/** Runs `work` for company A both ways and returns both answers. */
async function bothWays<T>(work: (client: ClientBase, orgId: string) => Promise<T>): Promise<{ withRls: T; withoutRls: T }> {
  const orgId = co.a.orgId;
  const withRls = await forTenant({ orgId, database: "HYPERDRIVE" }, (client) => work(client, orgId), { readOnly: true });
  const withoutRls = await withOwner(async (client) => {
    await client.query("BEGIN READ ONLY");
    try {
      return await work(client, orgId); // no company set: only the query's own WHERE keeps to A
    } finally {
      await client.query("ROLLBACK");
    }
  });
  return { withRls, withoutRls };
}

describe("every tool query keeps to the caller's company by itself", () => {
  it("runs as a role that really bypasses row-level security, or this check would prove nothing", async () => {
    const bypass = await withOwner(async (client) => {
      const { rows } = await client.query<{ b: boolean }>("SELECT rolbypassrls AS b FROM pg_roles WHERE rolname = current_user");
      return rows[0]!.b;
    });
    expect(bypass, "TEST_DATABASE_URL's role must have BYPASSRLS (Neon's owner does)").toBe(true);
  });

  it.each(QUESTION_NAMES)("answer_business_question: %s", async (question) => {
    const { withRls, withoutRls } = await bothWays((c, org) => answerQuestion(c, org, question, { year: null, limit: 20 }));
    expect(withoutRls).toEqual(withRls);
  });

  it.each(COMPARISONS)("compare_designs: %s", async (comparison) => {
    const { withRls, withoutRls } = await bothWays((c, org) => compareDesigns(c, org, comparison));
    expect(withoutRls).toEqual(withRls);
  });

  it("describe_schema", async () => {
    const { withRls, withoutRls } = await bothWays((c, org) => describeSalesSchema(c, org));
    expect(withoutRls).toEqual(withRls);
  });

  it.each([
    [{}],
    [{ customer: "secret" }],
    [{ product: "secret" }],
    [{ from: "2025-05-01", to: "2025-06-30" }],
  ])("list_orders with %j", async (filters) => {
    const all = { from: null, to: null, customer: null, product: null, ...filters };
    const { withRls, withoutRls } = await bothWays((c, org) => listOrders(c, org, all, { limit: 50, after: null }));
    expect(withoutRls).toEqual(withRls);
  });

  it.each(GROUP_BY)("get_sales_summary by %s", async (groupBy) => {
    const { withRls, withoutRls } = await bothWays((c, org) => salesSummary(c, org, groupBy, { from: null, to: null }, 24));
    expect(withoutRls).toEqual(withRls);
  });

  it.each(["Can I give a new customer a discount on their first order?", "office wifi password"])(
    "search_sales_policy: %s",
    async (text) => {
      const question = { model: TEST_MODEL, vector: testEmbed(text) };
      const { withRls, withoutRls } = await bothWays((c, org) => nearestPassages(c, org, question));
      expect(withoutRls).toEqual(withRls);
    },
  );

  it.each(["a reading lamp for a desk", "keeping vaccines cold"])("find_products: %s", async (text) => {
    const need = { model: TEST_MODEL, vector: testEmbed(text) };
    const { withRls, withoutRls } = await bothWays((c, org) => nearestProducts(c, org, need, 5));
    expect(withoutRls).toEqual(withRls);
  });

  it.each(["CBL-HDMI-2M", "Do we still sell the desk lamp?", "B-PRIVATE-1"])("find_products by words: %s", async (text) => {
    const need = { model: TEST_MODEL, vector: testEmbed(text) };
    const { withRls, withoutRls } = await bothWays((c, org) => productsByWords(c, org, text, need, 10));
    expect(withoutRls).toEqual(withRls);
    // A's own codes and names are found. B's code finds nothing for A, and as
    // the owner it would find B's product if the query forgot org_id.
    if (text !== "B-PRIVATE-1") expect(withRls.length, "the words search found nothing").toBeGreaterThan(0);
  });

  it("search_sales_policy and find_products report only the caller's models when nothing matches the question's", async () => {
    const other = { model: "some-other-model", vector: testEmbed("discount") };
    const { withRls, withoutRls } = await bothWays(async (c, org) => ({
      policies: await nearestPassages(c, org, other),
      products: await nearestProducts(c, org, other, 5),
    }));
    expect(withoutRls).toEqual(withRls);
  });

  it("open_order_form", async () => {
    const { withRls, withoutRls } = await bothWays((c, org) => orderOptions(c, org));
    expect(withoutRls).toEqual(withRls);
  });

  it("view_draft, even for a draft holding B's customer and product ids", async () => {
    const draft = {
      draftId: crypto.randomUUID(), customerId: B_ID, orderedOn: null, updatedAt: 0, submitting: false,
      lines: [{ productId: 1, quantity: 1 }, { productId: B_ID, quantity: 1 }],
    };
    const { withRls, withoutRls } = await bothWays((c, org) => viewDraft(c, org, draft));
    expect(withoutRls).toEqual(withRls);
    expect(withRls.customer).toBeNull();
    expect(JSON.stringify(withRls)).not.toContain("B Secret");
  });

  it("submit_draft's search for an order already saved, even given B's draft id", async () => {
    const draftId = crypto.randomUUID();
    await withOwner((client) =>
      client.query("UPDATE orders SET draft_id = $3 WHERE org_id = $1 AND order_id = $2", [co.b.orgId, B_ID, draftId]),
    );
    const { withRls, withoutRls } = await bothWays((c, org) => orderFromDraft(c, org, draftId));
    expect(withRls).toBeNull();
    expect(withoutRls).toBeNull();
  });

  it("create_order looks up the customer and products only in the caller's company", async () => {
    // As the owner, with no row-level security, inside a transaction that is
    // always rolled back: B's customer and product must still not be found.
    const attempt = (customerId: number, productId: number) =>
      withOwner(async (client) => {
        await client.query("BEGIN");
        try {
          return await createOrder(client, co.a.orgId, {
            customerId,
            orderedOn: "2025-12-31",
            lines: [{ product_id: productId, quantity: 1 }],
          });
        } finally {
          await client.query("ROLLBACK");
        }
      });
    await expect(attempt(B_ID, 1)).rejects.toBeInstanceOf(NotFoundInCompany);
    await expect(attempt(1, B_ID)).rejects.toBeInstanceOf(NotFoundInCompany);
    await expect(attempt(1, 1)).resolves.toMatchObject({ order_ref: expect.stringMatching(/^SO-2025-\d{4}$/) });
  });
});
