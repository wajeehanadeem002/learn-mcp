import { Buffer } from "node:buffer";
import { beforeAll, describe, expect, it } from "vitest";
import { migrateTestDatabase } from "./database";
import { signUpAndGetToken } from "./oauth";
import { callTool, errorText, structured } from "./support/mcp";
import { withOwner } from "./support/owner";
import { seedTestCompany } from "./support/seed";

/**
 * list_orders and get_sales_summary against a company seeded with the demo
 * year: 124 orders, all in 2025, total revenue 45,822.50, 11 customers and
 * 13 products. Each new tool is checked against answer_business_question, so
 * the three tools can't drift apart on what "revenue" means.
 */
let token = "";
let orgId = "";
beforeAll(async () => {
  await migrateTestDatabase();
  const user = await signUpAndGetToken("Order Pager");
  token = user.accessToken;
  orgId = user.orgId;
  await seedTestCompany(orgId);
});

type Order = { order_ref: string; ordered_on: string; customer: string; lines: number; total: string };
type Page = { orders: Order[]; next_cursor: string | null; matching: number | null };
type SummaryRow = { label: string; id: number | null; orders: number; units: number; revenue: string };
type Summary = {
  group_by: string;
  totals: { orders: number; units: number; revenue: string };
  groups: number;
  rows: SummaryRow[];
};
type Row = Record<string, string | number | null>;

const list = async (args: Record<string, unknown>) => structured<Page>(await callTool(token, "list_orders", args));
const summary = async (args: Record<string, unknown>) =>
  structured<Summary>(await callTool(token, "get_sales_summary", args));
const ask = async (question: string, extra: Record<string, unknown> = {}) =>
  structured<{ rows: Row[] }>(await callTool(token, "answer_business_question", { question, ...extra })).rows;

/** Adds money given as decimal text, in cents, so no floating-point drift. */
const add = (amounts: (string | number | null)[]) =>
  (amounts.reduce<number>((cents, a) => cents + Math.round(Number(a) * 100), 0) / 100).toFixed(2);

/** Every page for these filters, following next_cursor to the end. */
async function allPages(filters: Record<string, unknown>): Promise<Page[]> {
  const pages: Page[] = [];
  let cursor: string | undefined;
  do {
    const page = await list({ ...filters, ...(cursor ? { cursor } : {}) });
    pages.push(page);
    cursor = page.next_cursor ?? undefined;
  } while (cursor && pages.length < 20);
  return pages;
}

describe("list_orders", () => {
  it("pages through every order exactly once, newest first, adding up to the year's revenue", async () => {
    const pages = await allPages({ limit: 50 });
    expect(pages.map((p) => p.orders.length)).toEqual([50, 50, 24]);
    expect(pages.map((p) => p.matching)).toEqual([124, null, null]);
    expect(pages.at(-1)?.next_cursor).toBeNull();

    const orders = pages.flatMap((p) => p.orders);
    expect(new Set(orders.map((o) => o.order_ref)).size).toBe(124);
    const dates = orders.map((o) => o.ordered_on);
    expect(dates).toEqual([...dates].sort().reverse());
    expect(add(orders.map((o) => o.total))).toBe("45822.50");
    expect(orders.reduce((n, o) => n + o.lines, 0)).toBe(248);
  });

  it("returns 20 orders by default, all of them in the text, with the next cursor's actual value", async () => {
    const reply = await callTool(token, "list_orders", {});
    const page = structured<Page>(reply);
    expect(page.orders).toHaveLength(20);
    expect(page.next_cursor).toEqual(expect.any(String));
    const text = reply.result?.content?.[0]?.text ?? "";
    expect(text).toContain("124 order(s) match");
    // The value itself, not just its name: a client that shows the model only
    // the text (Claude chat does) must still be able to ask for the next page.
    expect(text).toContain(`cursor: "${page.next_cursor}"`);
    expect(text.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(20);
  });

  it("can be paged to the end from the text alone, seeing every order once", async () => {
    // Reads nothing but the text content, like a model in a client that hides
    // structuredContent, and follows the cursor it finds there.
    const refs: string[] = [];
    let cursor: string | undefined;
    for (let calls = 0; calls < 20; calls++) {
      const reply = await callTool(token, "list_orders", cursor ? { cursor } : {});
      const text = reply.result?.content?.[0]?.text ?? "";
      refs.push(...text.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2).split(",")[0]!));
      cursor = /cursor: "([^"]+)"/.exec(text)?.[1];
      if (!cursor) {
        expect(text).toContain("This is the last page.");
        break;
      }
    }
    expect(refs).toHaveLength(124);
    expect(new Set(refs).size).toBe(124);
    // Seven pages, and each call also reads the company's route (step 7), so
    // two Postgres connections per call: from a laptop far from Neon, that can pass 30 seconds.
  }, 90_000);

  it("filters by date range, matching answer_business_question's March", async () => {
    const pages = await allPages({ from: "2025-03-01", to: "2025-03-31" });
    const orders = pages.flatMap((p) => p.orders);
    expect(orders.every((o) => o.ordered_on >= "2025-03-01" && o.ordered_on <= "2025-03-31")).toBe(true);
    const march = (await ask("monthly_revenue", { year: 2025 })).find((r) => r.month === "2025-03");
    expect(pages[0]?.matching).toBe(march?.orders);
    expect(add(orders.map((o) => o.total))).toBe(march?.revenue);
  });

  it("filters by part of a customer's name, in any case", async () => {
    const pages = await allPages({ customer: "HARBOR", limit: 50 });
    const orders = pages.flatMap((p) => p.orders);
    expect(orders.length).toBeGreaterThan(0);
    expect(new Set(orders.map((o) => o.customer))).toEqual(new Set(["Blue Harbor Cafe"]));
    const harbor = (await summary({ group_by: "customer", limit: 24 })).rows.find((r) => r.label === "Blue Harbor Cafe");
    expect(orders).toHaveLength(harbor?.orders ?? -1);
  });

  it("filters by a product anywhere in the order", async () => {
    const pages = await allPages({ product: "lamp", limit: 50 });
    const expected = await withOwner(async (client) => {
      const { rows } = await client.query<{ n: number }>(
        `SELECT count(DISTINCT i.order_id)::int AS n
         FROM order_items i JOIN products p USING (org_id, product_id)
         WHERE i.org_id = $1 AND p.name ILIKE '%lamp%'`,
        [orgId],
      );
      return rows[0]?.n;
    });
    expect(pages[0]?.matching).toBe(expected);
    expect(pages.flatMap((p) => p.orders)).toHaveLength(expected ?? -1);
  });

  it("treats % and _ in a search as plain characters, not wildcards", async () => {
    expect((await list({ customer: "%" })).matching).toBe(0);
    expect((await list({ product: "_" })).matching).toBe(0);
  });

  it("says plainly when nothing matches", async () => {
    const reply = await callTool(token, "list_orders", { from: "2024-01-01", to: "2024-12-31" });
    expect(structured<Page>(reply)).toEqual({ orders: [], next_cursor: null, matching: 0 });
    expect(reply.result?.content?.[0]?.text).toContain("No orders match");
  });

  it.each([
    [{ cursor: "not-a-cursor" }, "cursor isn't one list_orders gave out"],
    [{ cursor: Buffer.from(JSON.stringify({ v: 1, d: "2025-01-01", id: -5 })).toString("base64url") }, "cursor isn't one"],
    [{ from: "2025-06-01", to: "2025-01-01" }, "is after to"],
    [{ from: "1 March 2025" }, "YYYY-MM-DD"],
    [{ limit: 51 }, "limit can be at most 50"],
    [{ customer: "" }, "customer can't be empty"],
    [{ org_id: "someone-else" }, "company always comes from the user's sign-in"],
  ])("rejects %j with a message that says how to fix it", async (args, hint) => {
    expect(errorText(await callTool(token, "list_orders", args))).toContain(hint);
  });
});

describe("get_sales_summary", () => {
  it("by month: the same 12 months and revenue as monthly_revenue", async () => {
    const s = await summary({ group_by: "month" });
    expect(s.totals).toEqual({ orders: 124, units: expect.any(Number), revenue: "45822.50" });
    expect(s.groups).toBe(12);
    const monthly = await ask("monthly_revenue", { year: 2025 });
    expect(s.rows.map((r) => ({ month: r.label, orders: r.orders, revenue: r.revenue }))).toEqual(monthly);
    expect(s.rows.every((r) => r.id === null)).toBe(true);
  });

  it("by month with a limit keeps the latest months, in calendar order", async () => {
    const s = await summary({ group_by: "month", limit: 3 });
    expect(s.rows.map((r) => r.label)).toEqual(["2025-10", "2025-11", "2025-12"]);
    expect(s.groups).toBe(12);
    expect(s.totals.revenue).toBe("45822.50"); // the totals cover the whole range, not just the rows shown
  });

  it("by product: the same top products as top_products, with their ids and how many there are", async () => {
    const reply = await callTool(token, "get_sales_summary", { group_by: "product", limit: 3 });
    const s = structured<Summary>(reply);
    expect(s.groups).toBe(13);
    const top = await ask("top_products", { limit: 3 });
    expect(s.rows.map((r) => ({ product: r.label, units: r.units, revenue: r.revenue }))).toEqual(
      top.map((r) => ({ product: r.product, units: r.units, revenue: r.revenue })),
    );
    expect(s.rows.every((r) => Number.isInteger(r.id))).toBe(true);
    expect(reply.result?.content?.[0]?.text).toContain("The top 3 of 13 products by revenue");
  });

  it("by customer: all 11, adding up to the total, like best_customers", async () => {
    const s = await summary({ group_by: "customer", limit: 24 });
    expect(s.rows).toHaveLength(11);
    expect(add(s.rows.map((r) => r.revenue))).toBe("45822.50");
    const best = await ask("best_customers", { limit: 20 });
    expect(s.rows.map((r) => r.label)).toEqual(best.map((r) => r.customer));
  });

  it("covers only the date range given", async () => {
    const s = await summary({ group_by: "month", from: "2025-03-01", to: "2025-04-30" });
    expect(s.rows.map((r) => r.label)).toEqual(["2025-03", "2025-04"]);
    expect(s.totals.revenue).toBe(add(s.rows.map((r) => r.revenue)));
  });

  it("says plainly when there are no sales in the range", async () => {
    const reply = await callTool(token, "get_sales_summary", { group_by: "product", from: "2024-01-01", to: "2024-12-31" });
    expect(structured<Summary>(reply)).toMatchObject({ totals: { orders: 0, units: 0, revenue: "0" }, groups: 0, rows: [] });
    expect(reply.result?.content?.[0]?.text).toContain("No sales");
  });

  it.each([
    [{ group_by: "week" }, "group_by must be one of: month, product, customer"],
    [{ group_by: "month", limit: 25 }, "limit can be at most 24"],
    [{ group_by: "month", from: "2025-12-01", to: "2025-01-01" }, "is after to"],
    [{ group_by: "month", sql: "SELECT 1" }, "never accepts SQL"],
  ])("rejects %j with a message that says how to fix it", async (args, hint) => {
    expect(errorText(await callTool(token, "get_sales_summary", args))).toContain(hint);
  });
});
