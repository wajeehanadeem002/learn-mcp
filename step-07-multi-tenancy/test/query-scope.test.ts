import type { ClientBase } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db/client";
import { compareDesigns, COMPARISONS } from "../src/sales/compare";
import { createOrder, NotFoundInCompany } from "../src/sales/create-order";
import { listOrders } from "../src/sales/orders";
import { answerQuestion, QUESTION_NAMES } from "../src/sales/questions";
import { describeSalesSchema } from "../src/sales/schema";
import { GROUP_BY, salesSummary } from "../src/sales/summary";
import { migrateTestDatabase } from "./database";
import { withOwner } from "./support/owner";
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
