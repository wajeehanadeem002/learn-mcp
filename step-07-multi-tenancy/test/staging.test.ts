import { describe, expect, it } from "vitest";
import { forTenant } from "../src/db/client";

/**
 * 0001_staging_flat_sales.sql loads the demo company's flat spreadsheet. The
 * data is generated deterministically, so these numbers are exact:
 *   120 generated orders, order n has 1 + n % 3 lines: 40 orders each of 1, 2
 *   and 3 lines = 240 lines, plus 4 rows typed by hand = 244 lines, 124 orders.
 *
 * Every query is scoped to the demo company. Other test files run in parallel
 * and seed copies of this data under their own companies (test/support/seed.ts),
 * so an unscoped count would depend on which file happened to run first.
 */
const DEMO = "demo-stockroom";

async function one<T>(sql: string): Promise<T> {
  return forTenant({ orgId: DEMO, database: "HYPERDRIVE" }, async (client) => (await client.query(sql, [DEMO])).rows[0] as T, { readOnly: true });
}

describe("the flat sales spreadsheet (staging.flat_sales)", () => {
  it("holds a year of sales for the demo company, one row per order line", async () => {
    const totals = await one<Record<string, number>>(`
      SELECT count(*)::int AS lines,
             count(DISTINCT order_ref)::int AS orders,
             count(DISTINCT customer_email)::int AS customers,
             count(DISTINCT date_trunc('month', order_date))::int AS months
      FROM staging.flat_sales WHERE org_id = $1`);
    expect(totals).toEqual({ lines: 244, orders: 124, customers: 11, months: 12 });
  });

  it("has three cells that list several products (the 1NF problem)", async () => {
    const { cells } = await one<{ cells: number }>(
      "SELECT count(*)::int AS cells FROM staging.flat_sales WHERE org_id = $1 AND product_name LIKE '%;%'",
    );
    expect(cells).toBe(3);
  });

  it("shows one customer in two cities (an update anomaly)", async () => {
    const rows = await forTenant({ orgId: DEMO, database: "HYPERDRIVE" }, async (client) => {
      const result = await client.query<{ city: string; rows: number }>(
        `
        SELECT customer_city AS city, count(*)::int AS rows FROM staging.flat_sales
        WHERE org_id = $1 AND customer_email = 'buying@blueharbor.example' GROUP BY 1 ORDER BY 1`,
        [DEMO],
      );
      return result.rows;
    }, { readOnly: true });
    expect(rows).toEqual([
      { city: "Islamabad", rows: 9 },
      { city: "Lahore", rows: 15 },
    ]);
  });

  it("shows one product in two categories, and the Desk Lamp at two prices", async () => {
    const facts = await one<{ chair_categories: number; lamp_prices: string }>(`
      SELECT
        (SELECT count(DISTINCT category)::int FROM staging.flat_sales WHERE org_id = $1 AND product_name = 'Office Chair') AS chair_categories,
        (SELECT string_agg(DISTINCT unit_price, ', ' ORDER BY unit_price) FROM staging.flat_sales WHERE org_id = $1 AND product_name = 'Desk Lamp') AS lamp_prices`);
    expect(facts).toEqual({ chair_categories: 2, lamp_prices: "24.00, 26.50" });
  });

  it("holds the only record of Kestrel Studio and the Monitor Arm on a single row (a delete anomaly)", async () => {
    const { rows } = await one<{ rows: number }>(`
      SELECT count(*)::int AS rows FROM staging.flat_sales
      WHERE org_id = $1 AND (customer_email = 'hello@kestrelstudio.example' OR product_name = 'Monitor Arm')`);
    expect(rows).toBe(1);
  });
});
