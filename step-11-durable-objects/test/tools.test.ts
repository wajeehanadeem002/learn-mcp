import { beforeAll, describe, expect, it } from "vitest";
import { migrateTestDatabase } from "./database";
import { signUpAndGetToken } from "./oauth";
import { callTool, structured } from "./support/mcp";
import { seedTestCompany } from "./support/seed";

/**
 * The three sales tools against a company seeded with the demo year. The demo
 * data is deterministic, so the expected values are exact:
 *   124 orders and 248 order lines, total revenue 45,822.50 (checked by
 *   migration 0004 against the 1NF lines), 11 customers, 13 products.
 */
let token = "";
beforeAll(async () => {
  await migrateTestDatabase();
  const user = await signUpAndGetToken("Tool Tester");
  token = user.accessToken;
  await seedTestCompany(user.orgId);
});

type Row = Record<string, string | number | null>;
type Answer = { question: string; year: number | null; columns: string[]; rows: Row[] };

async function ask(question: string, extra: Record<string, unknown> = {}): Promise<Answer> {
  return structured<Answer>(await callTool(token, "answer_business_question", { question, ...extra }));
}

/** Adds money given as decimal text, in cents, so no floating-point drift. */
const total = (rows: Row[], column = "revenue") =>
  (rows.reduce((cents, r) => cents + Math.round(Number(r[column]) * 100), 0) / 100).toFixed(2);

describe("answer_business_question", () => {
  it("monthly_revenue: 12 months that add up to the year's revenue", async () => {
    const answer = await ask("monthly_revenue", { year: 2025 });
    expect(answer.columns).toEqual(["month", "orders", "revenue"]);
    expect(answer.rows.map((r) => r.month)).toEqual(
      Array.from({ length: 12 }, (_, i) => `2025-${String(i + 1).padStart(2, "0")}`),
    );
    expect(total(answer.rows)).toBe("45822.50");
    // One order every three days from 1 January: days 0, 3, ..., 30 are in January.
    expect(answer.rows[0]).toMatchObject({ month: "2025-01", orders: 11 });
    expect(answer.rows.reduce((n, r) => n + Number(r.orders), 0)).toBe(124);
  });

  it("average_order_value: 124 orders, 45,822.50, so 369.54 per order", async () => {
    const answer = await ask("average_order_value");
    // 45822.50 / 124 = 369.536..., rounded to cents.
    expect(answer.rows).toEqual([{ orders: 124, revenue: "45822.50", average_order_value: "369.54" }]);
  });

  it("covers no orders in a year with no sales", async () => {
    expect((await ask("monthly_revenue", { year: 2024 })).rows).toEqual([]);
    expect((await ask("average_order_value", { year: 2024 })).rows).toEqual([
      { orders: 0, revenue: "0", average_order_value: "0" },
    ]);
  });

  it("top_products and best_customers rank by revenue and respect the limit", async () => {
    const products = await ask("top_products", { limit: 3 });
    expect(products.rows).toHaveLength(3);
    const revenues = products.rows.map((r) => Number(r.revenue));
    expect(revenues).toEqual([...revenues].sort((a, b) => b - a));

    // All 11 customers, whose spending adds up to the total.
    const customers = await ask("best_customers", { limit: 20 });
    expect(customers.rows).toHaveLength(11);
    expect(total(customers.rows)).toBe("45822.50");
  });

  it("revenue_by_category: the four categories, adding up to the total", async () => {
    const answer = await ask("revenue_by_category");
    expect(answer.rows.map((r) => r.category).sort()).toEqual(["Cables", "Furniture", "Lighting", "Stationery"]);
    expect(total(answer.rows)).toBe("45822.50");
    const share = answer.rows.reduce((sum, r) => sum + Number(r.share_percent), 0);
    expect(share).toBeGreaterThan(99.8);
    expect(share).toBeLessThan(100.2);
  });

  it("revenue_by_city uses each customer's current city", async () => {
    const answer = await ask("revenue_by_city");
    expect(total(answer.rows)).toBe("45822.50");
    // Blue Harbor Cafe moved, so no customer is counted in Lahore twice and
    // Islamabad has Cedar & Co, Horizon Co-working and Blue Harbor Cafe.
    expect(answer.rows.find((r) => r.city === "Islamabad")?.customers).toBe(3);
    expect(answer.rows.find((r) => r.city === "Lahore")?.customers).toBe(1);
  });

  it("repeat_customers leaves out the one-off customer", async () => {
    const answer = await ask("repeat_customers", { limit: 20 });
    expect(answer.rows).toHaveLength(10);
    expect(answer.rows.some((r) => r.customer === "Kestrel Studio")).toBe(false);
    expect(answer.rows[0]?.first_order).toMatch(/^2025-\d{2}-\d{2}$/);
  });

  it("products_never_sold: none in 2025, all 13 in 2024", async () => {
    expect((await ask("products_never_sold", { year: 2025 })).rows).toEqual([]);
    expect((await ask("products_never_sold", { year: 2024 })).rows).toHaveLength(13);
  });

  it("largest_orders: the first is at least as big as every other order", async () => {
    const all = await ask("largest_orders", { limit: 20 });
    const top = await ask("largest_orders", { limit: 1 });
    expect(top.rows).toHaveLength(1);
    const biggest = Number(top.rows[0]?.total);
    expect(all.rows.every((r) => Number(r.total) <= biggest)).toBe(true);
  });

  it("price_changes shows the Desk Lamp sold at its old price (the copy on purpose)", async () => {
    const answer = await ask("price_changes");
    expect(answer.rows).toHaveLength(1);
    expect(answer.rows[0]).toMatchObject({ product: "Desk Lamp", list_price: "26.50", prices_paid: "24.00, 26.50" });
    expect(Number(answer.rows[0]?.lines_at_other_prices)).toBeGreaterThan(0);
  });
});

describe("describe_schema", () => {
  type Table = {
    name: string;
    rowsInYourCompany: number;
    columns: { name: string; type: string; nullable: boolean }[];
    primaryKey: string;
    foreignKeys: string[];
    unique: string[];
    checks: string[];
  };

  it("describes the five tables, with the company in every key and the caller's row counts", async () => {
    const { tables } = structured<{ tables: Table[] }>(await callTool(token, "describe_schema", {}));
    expect(tables.map((t) => t.name)).toEqual(["categories", "customers", "products", "orders", "order_items"]);
    expect(Object.fromEntries(tables.map((t) => [t.name, t.rowsInYourCompany]))).toEqual({
      categories: 4,
      customers: 11,
      products: 13,
      orders: 124,
      order_items: 248,
    });

    for (const table of tables) {
      expect(table.primaryKey, table.name).toMatch(/^PRIMARY KEY \(org_id, /);
      expect(table.columns.find((c) => c.name === "org_id")?.type, table.name).toBe("tenant_id");
      // No NULLs in the 3NF design, except the product description columns
      // from 0009 (a new product may have no description yet, and an
      // embedding exists only after `npm run embed`) and its code from 0011, and
      // the draft an order came from (0014), which most orders don't have.
      const nullable = table.columns.filter((c) => c.nullable).map((c) => c.name);
      const allowed: Record<string, string[]> = {
        products: ["description", "description_embedding", "description_model", "sku"],
        orders: ["draft_id"],
      };
      expect(nullable, table.name).toEqual(allowed[table.name] ?? []);
      for (const fk of table.foreignKeys) expect(fk, table.name).toMatch(/^FOREIGN KEY \(org_id, /);
    }

    const items = tables.find((t) => t.name === "order_items")!;
    expect(items.foreignKeys).toEqual(
      expect.arrayContaining([
        expect.stringContaining("REFERENCES orders(org_id, order_id) ON DELETE CASCADE"),
        expect.stringContaining("REFERENCES products(org_id, product_id)"),
      ]),
    );
    expect(items.checks.join(" ")).toContain("quantity > 0");
    expect(tables.find((t) => t.name === "customers")?.unique).toEqual(["UNIQUE (org_id, email)"]);
  });
});

describe("compare_designs", () => {
  type Comparison = {
    comparison: string;
    flat: { columns: string[]; rows: Row[] };
    normalized: { columns: string[]; rows: Row[] };
    anomalies: string[];
  };
  const compare = async (comparison: string) =>
    structured<Comparison>(await callTool(token, "compare_designs", { comparison }));

  it("customer_cities: two cities in the flat sheet, one in the customers table", async () => {
    const result = await compare("customer_cities");
    expect(result.flat.rows).toEqual([{ email: "buying@blueharbor.example", cities: "Islamabad, Lahore", rows: 24 }]);
    expect(result.normalized.rows).toEqual([
      { email: "buying@blueharbor.example", name: "Blue Harbor Cafe", city: "Islamabad" },
    ]);
    expect(result.anomalies).toHaveLength(1);
    expect(result.anomalies[0]).toContain("update anomaly");
  });

  it("product_categories: the stray 'Seating', and the list cells", async () => {
    const result = await compare("product_categories");
    expect(result.flat.rows).toEqual([{ product: "Office Chair", categories: "Furniture (9), Seating (1)" }]);
    expect(result.normalized.rows).toEqual([{ product: "Office Chair", category: "Furniture" }]);
    expect(result.anomalies.join(" ")).toContain("3 spreadsheet row(s) list several products");
  });

  it("revenue_by_category: the flat total misses the list cells", async () => {
    const result = await compare("revenue_by_category");
    // Worked out by hand from the three list cells in 0001:
    //   SO-2025-0122: 26.50 x 1 + 9.50 x 2          =  45.50
    //   SO-2025-0123: 3.75 x 10 + 6.20 x 5 + 21 x 2 = 110.50
    //   SO-2025-0124: 14.00 x 3 + 18.00 x 1          =  60.00
    // 45,822.50 - 216.00 = 45,606.50 is all the flat sheet can sum.
    expect(total(result.flat.rows)).toBe("45606.50");
    expect(total(result.normalized.rows)).toBe("45822.50");
    expect(result.flat.rows.map((r) => r.category)).toContain("Seating");
    expect(result.normalized.rows.map((r) => r.category)).not.toContain("Seating");
    const findings = result.anomalies.join(" ");
    expect(findings).toContain('"Seating"');
    expect(findings).toContain("45606.50 from the flat sheet versus 45822.50");
  });
});
