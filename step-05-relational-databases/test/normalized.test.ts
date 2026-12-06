import { describe, expect, it } from "vitest";
import { withReadOnly } from "../src/db/client";

/**
 * The 3NF tables built by migrations 0002 to 0004, read the way the Worker
 * reads them: through withReadOnly, against this test run's own database.
 */
async function rows<T>(sql: string): Promise<T[]> {
  return withReadOnly(async (client) => (await client.query(sql)).rows as T[]);
}

describe("normalizing the flat spreadsheet", () => {
  it("keeps every order line and every order: 3 list cells became 7 lines", async () => {
    const [counts] = await rows<Record<string, number>>(`
      SELECT (SELECT count(*)::int FROM staging.order_lines_1nf) AS lines_1nf,
             (SELECT count(*)::int FROM order_items) AS order_items,
             (SELECT count(*)::int FROM orders) AS orders,
             (SELECT count(*)::int FROM customers) AS customers,
             (SELECT count(*)::int FROM products) AS products,
             (SELECT count(*)::int FROM categories) AS categories`);
    expect(counts).toEqual({ lines_1nf: 248, order_items: 248, orders: 124, customers: 11, products: 13, categories: 4 });
  });

  it("gives the same total revenue as the 1NF lines, worked out another way", async () => {
    // From the 1NF table directly, versus through the joins the tools will use.
    const [totals] = await rows<{ from_1nf: string; from_3nf: string }>(`
      SELECT (SELECT sum(quantity * unit_price) FROM staging.order_lines_1nf)::text AS from_1nf,
             (SELECT sum(i.quantity * i.unit_price)
                FROM orders o
                JOIN order_items i USING (org_id, order_id)
                JOIN customers c USING (org_id, customer_id)
                JOIN products p USING (org_id, product_id)
                JOIN categories g USING (org_id, category_id))::text AS from_3nf`);
    expect(totals).toEqual({ from_1nf: "45822.50", from_3nf: "45822.50" });
  });

  it("stores each customer's city once, the latest one", async () => {
    const result = await rows<{ city: string }>(
      "SELECT city FROM customers WHERE email = 'buying@blueharbor.example'",
    );
    expect(result).toEqual([{ city: "Islamabad" }]);
  });

  it("gives each product one category, so the stray 'Seating' is gone", async () => {
    const result = await rows<{ category: string }>(`
      SELECT g.name AS category FROM products p JOIN categories g USING (org_id, category_id)
      WHERE p.name = 'Office Chair'`);
    expect(result).toEqual([{ category: "Furniture" }]);
    const names = await rows<{ name: string }>("SELECT name FROM categories ORDER BY name");
    expect(names.map((n) => n.name)).toEqual(["Cables", "Furniture", "Lighting", "Stationery"]);
  });

  it("keeps the price paid on each line, apart from today's list price (the copy on purpose)", async () => {
    const [lamp] = await rows<{ list_price: string; paid: string }>(`
      SELECT p.list_price::text AS list_price,
             string_agg(DISTINCT i.unit_price::text, ', ' ORDER BY i.unit_price::text) AS paid
      FROM products p JOIN order_items i USING (org_id, product_id)
      WHERE p.name = 'Desk Lamp'
      GROUP BY p.list_price`);
    expect(lamp).toEqual({ list_price: "26.50", paid: "24.00, 26.50" });
  });

  it("splits a list cell into one order line per product, in the order listed", async () => {
    const lines = await rows<{ line_no: number; product: string; quantity: number; unit_price: string }>(`
      SELECT i.line_no, p.name AS product, i.quantity, i.unit_price::text AS unit_price
      FROM orders o JOIN order_items i USING (org_id, order_id) JOIN products p USING (org_id, product_id)
      WHERE o.order_ref = 'SO-2025-0123' ORDER BY i.line_no`);
    expect(lines).toEqual([
      { line_no: 1, product: "Notebook A5", quantity: 10, unit_price: "3.75" },
      { line_no: 2, product: "Gel Pens 10-pack", quantity: 5, unit_price: "6.20" },
      { line_no: 3, product: "Desk Organizer", quantity: 2, unit_price: "21.00" },
    ]);
  });

  it("puts every row in the demo company until someone seeds their own", async () => {
    const companies = await rows<{ org_id: string }>(
      "SELECT DISTINCT org_id FROM orders UNION SELECT DISTINCT org_id FROM customers",
    );
    expect(companies).toEqual([{ org_id: "demo-stockroom" }]);
  });
});
