import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { migrateTestDatabase } from "./database";
import { signUpAndGetToken, withToken } from "./oauth";
import { callTool, mcpRequest, readJsonRpc, structured } from "./support/mcp";
import { type TestDatabase, withOwner } from "./support/owner";
import { seedTestCompany, setTier } from "./support/seed";

/**
 * The tenant router (step 7, instruction 4). The test run has two databases,
 * like production's two tiers: the shared one behind HYPERDRIVE and the
 * enterprise tier's own behind HYPERDRIVE_ENTERPRISE. Each test checks, as the
 * owner of each database, where a company's rows really are and where its
 * calls really went.
 */

beforeAll(migrateTestDatabase);

const ENTERPRISE = "HYPERDRIVE_ENTERPRISE";

type Answer = { rows: Record<string, unknown>[] };
const sumRevenue = (rows: Record<string, unknown>[]) =>
  (rows.reduce((cents, r) => cents + Math.round(Number(r.revenue) * 100), 0) / 100).toFixed(2);

/** How many orders a company has in one database, counted by that database's owner. */
async function ordersIn(database: TestDatabase, orgId: string): Promise<number> {
  return withOwner(async (client) => {
    const { rows } = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId]);
    return rows[0]!.n;
  }, database);
}

/** One customer and one product of a company, read from the given database by its owner. */
async function someIds(database: TestDatabase, orgId: string): Promise<{ customer: number; product: number }> {
  return withOwner(async (client) => {
    const { rows } = await client.query<{ customer: number; product: number }>(
      `SELECT (SELECT min(customer_id) FROM customers WHERE org_id = $1)::int AS customer,
              (SELECT min(product_id) FROM products WHERE org_id = $1)::int AS product`,
      [orgId],
    );
    return rows[0]!;
  }, database);
}

async function enterpriseCompany(name: string) {
  const user = await signUpAndGetToken(name);
  await seedTestCompany(user.orgId, "dedicated");
  await setTier(user.orgId, "dedicated", ENTERPRISE);
  return user;
}

describe("a dedicated (enterprise) company", () => {
  it("reads from its own database: the shared database has none of its rows", async () => {
    const ent = await enterpriseCompany("Erin Enterprise");
    expect(await ordersIn("dedicated", ent.orgId)).toBeGreaterThan(0);
    expect(await ordersIn("shared", ent.orgId)).toBe(0);

    // Exactly the demo year, so every figure came from the dedicated database.
    const answer = structured<Answer>(
      await callTool(ent.accessToken, "answer_business_question", { question: "monthly_revenue", year: 2025 }),
    );
    expect(answer.rows).toHaveLength(12);
    expect(sumRevenue(answer.rows)).toBe("45822.50");
  }, 60_000);

  it("writes to its own database: create_order adds the order there and nothing to the shared one", async () => {
    const ent = await enterpriseCompany("Eli Enterprise");
    const { customer, product } = await someIds("dedicated", ent.orgId);
    const before = await ordersIn("dedicated", ent.orgId);

    const created = structured<{ order_ref: string }>(
      await callTool(ent.accessToken, "create_order", { customer_id: customer, lines: [{ product_id: product, quantity: 2 }] }),
    );
    expect(created.order_ref).toMatch(/^SO-/);
    expect(await ordersIn("dedicated", ent.orgId)).toBe(before + 1);
    expect(await ordersIn("shared", ent.orgId)).toBe(0);
  }, 60_000);

  it("gets the same tools, with the same schemas, as a shared company", async () => {
    const [ent, shared] = await Promise.all([enterpriseCompany("Eve Enterprise"), signUpAndGetToken("Sam Shared")]);
    const list = async (token: string) =>
      (await readJsonRpc(await exports.default.fetch(withToken(mcpRequest("tools/list"), token)))).result?.tools;
    expect(await list(ent.accessToken)).toEqual(await list(shared.accessToken));
  }, 60_000);
});

describe("a shared company", () => {
  it("never sees a dedicated company's rows, and its own stay in the shared database", async () => {
    const [ent, shared] = await Promise.all([enterpriseCompany("Ezra Enterprise"), signUpAndGetToken("Sara Shared")]);
    await seedTestCompany(shared.orgId);

    const own = structured<Answer>(
      await callTool(shared.accessToken, "answer_business_question", { question: "monthly_revenue", year: 2025 }),
    );
    expect(sumRevenue(own.rows)).toBe("45822.50"); // its own year, once: nothing added from the other database
    expect(await ordersIn("dedicated", shared.orgId)).toBe(0);
    expect(await ordersIn("shared", ent.orgId)).toBe(0);
  }, 60_000);
});

describe("the route is read on every request", () => {
  it("follows a company moved back to the shared tier on its next call, with the same token", async () => {
    const ent = await enterpriseCompany("Mo Mover");
    const ask = async () =>
      structured<Answer>(await callTool(ent.accessToken, "answer_business_question", { question: "monthly_revenue" })).rows;
    expect((await ask()).length).toBeGreaterThan(0); // dedicated: its seeded data

    await setTier(ent.orgId, "shared");
    expect(await ask()).toEqual([]); // shared: it has no rows there
  }, 60_000);

  it("refuses the request, and never falls back to the shared database, when the company's database is missing", async () => {
    const user = await signUpAndGetToken("Nadia Nowhere");
    await seedTestCompany(user.orgId); // data in the SHARED database, which must not be used
    await setTier(user.orgId, "dedicated", "HYPERDRIVE_MISSING");
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await exports.default.fetch(
      withToken(
        mcpRequest("tools/call", { name: "answer_business_question", arguments: { question: "monthly_revenue" } }, 1, "answer_business_question"),
        user.accessToken,
      ),
    );
    expect(response.status).toBe(503);
    const body = await readJsonRpc(response);
    expect(body.error?.message).toContain("not available");
    expect(body.result).toBeUndefined(); // no tool ran
    expect(JSON.stringify(body)).not.toContain("HYPERDRIVE_MISSING"); // internal names stay out of the reply
    errorLog.mockRestore();
  }, 60_000);
});
