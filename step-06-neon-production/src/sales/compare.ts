import type { ClientBase } from "pg";
import { z } from "zod";
import { Cell } from "./questions";

/**
 * compare_designs: the same question asked of the flat spreadsheet
 * (staging.flat_sales) and of the normalized tables, side by side, with the
 * anomalies the flat design causes spelled out.
 *
 * The flat queries are written the way someone would use the spreadsheet
 * itself (group by the typed text, sum the cells that are numbers), so the
 * differences are the ones a real user of that spreadsheet would hit.
 * Both sides are scoped to the caller's company ($1).
 */

export const COMPARISONS = ["customer_cities", "product_categories", "revenue_by_category"] as const;
export type Comparison = (typeof COMPARISONS)[number];

const Side = z.object({
  columns: z.array(z.string()),
  rows: z.array(z.record(z.string(), Cell)),
});
type Side = z.infer<typeof Side>;

export const DesignComparison = z.object({
  comparison: z.enum(COMPARISONS),
  question: z.string().describe("The question both designs were asked."),
  flat: Side.describe("The answer from the flat spreadsheet, staging.flat_sales."),
  normalized: Side.describe("The answer from the normalized tables."),
  anomalies: z.array(z.string()).describe("What the flat design gets wrong, one finding per item. Empty if none."),
});
export type DesignComparison = z.infer<typeof DesignComparison>;

type Row = Record<string, string | number | null>;

async function side(client: ClientBase, sql: string, orgId: string, columns: string[]): Promise<Side> {
  const { rows } = await client.query<Row>(sql, [orgId]);
  return { columns, rows };
}

// A spreadsheet row whose cells list several products ("Desk Lamp; USB-C Cable").
const LIST_CELL = `product_name LIKE '%;%'`;

async function listCells(client: ClientBase, orgId: string): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id = $1 AND ${LIST_CELL}`,
    [orgId],
  );
  return rows[0]?.n ?? 0;
}

export async function compareDesigns(client: ClientBase, orgId: string, comparison: Comparison): Promise<DesignComparison> {
  switch (comparison) {
    case "customer_cities": {
      // Flat: the city is typed on every row, so one customer can have several.
      const flat = await side(
        client,
        `SELECT customer_email AS email,
                string_agg(DISTINCT customer_city, ', ' ORDER BY customer_city) AS cities,
                count(*)::int AS rows
         FROM staging.flat_sales
         WHERE org_id = $1
         GROUP BY customer_email
         HAVING count(DISTINCT customer_city) > 1
         ORDER BY customer_email`,
        orgId,
        ["email", "cities", "rows"],
      );
      // Normalized: the same customers, whose city is stored once.
      const normalized = await side(
        client,
        `SELECT c.email, c.name, c.city
         FROM customers AS c
         WHERE c.org_id = $1
           AND c.email IN (
             SELECT customer_email FROM staging.flat_sales WHERE org_id = $1
             GROUP BY customer_email HAVING count(DISTINCT customer_city) > 1
           )
         ORDER BY c.email`,
        orgId,
        ["email", "name", "city"],
      );
      const anomalies = flat.rows.map(
        (r) => `${r.email} has ${String(r.cities).split(", ").length} different cities (${r.cities}) across ${r.rows} rows: an update anomaly, because the city is retyped on every order.`,
      );
      return { comparison, question: "Which city is each customer in?", flat, normalized, anomalies };
    }

    case "product_categories": {
      // Flat: the category is typed on every line. List cells are left out,
      // because their category cell is a list too.
      const flat = await side(
        client,
        `SELECT product_name AS product,
                -- "Furniture (9), Seating (1)": each category and how many rows use it.
                string_agg(category || ' (' || uses || ')', ', ' ORDER BY uses DESC, category) AS categories
         FROM (
           SELECT product_name, category, count(*)::int AS uses
           FROM staging.flat_sales
           WHERE org_id = $1 AND NOT ${LIST_CELL}
           GROUP BY product_name, category
         ) AS per_category
         GROUP BY product_name
         HAVING count(*) > 1
         ORDER BY product_name`,
        orgId,
        ["product", "categories"],
      );
      const normalized = await side(
        client,
        `SELECT p.name AS product, g.name AS category
         FROM products AS p
         JOIN categories AS g ON g.org_id = p.org_id AND g.category_id = p.category_id
         WHERE p.org_id = $1
           AND p.name IN (
             SELECT product_name FROM staging.flat_sales WHERE org_id = $1 AND NOT ${LIST_CELL}
             GROUP BY product_name HAVING count(DISTINCT category) > 1
           )
         ORDER BY p.name`,
        orgId,
        ["product", "category"],
      );
      const lists = await listCells(client, orgId);
      const anomalies = flat.rows.map(
        (r) => `${r.product} is filed under more than one category (rows in brackets): ${r.categories}. The category depends on the product, so it should be stored once.`,
      );
      if (lists > 0) {
        anomalies.push(`${lists} spreadsheet row(s) list several products and categories in one cell, so they can't be grouped by category at all (a 1NF violation).`);
      }
      return { comparison, question: "Which category is each product in?", flat, normalized, anomalies };
    }

    case "revenue_by_category": {
      // Flat: group by the typed category and sum the cells that hold one
      // number. List cells ("26.50; 9.50") can't be summed, so they're skipped,
      // as a spreadsheet SUMIF would skip text.
      const flat = await side(
        client,
        `SELECT category,
                count(*)::int AS rows,
                sum(unit_price::numeric * quantity::int)::text AS revenue
         FROM staging.flat_sales
         WHERE org_id = $1 AND NOT ${LIST_CELL}
         GROUP BY category
         ORDER BY category`,
        orgId,
        ["category", "rows", "revenue"],
      );
      const normalized = await side(
        client,
        `SELECT g.name AS category,
                count(*)::int AS lines,
                sum(i.quantity * i.unit_price)::text AS revenue
         FROM order_items AS i
         JOIN products AS p   ON p.org_id = i.org_id AND p.product_id = i.product_id
         JOIN categories AS g ON g.org_id = p.org_id AND g.category_id = p.category_id
         WHERE i.org_id = $1
         GROUP BY g.name
         ORDER BY g.name`,
        orgId,
        ["category", "lines", "revenue"],
      );

      const anomalies: string[] = [];
      const normalizedNames = new Set(normalized.rows.map((r) => r.category));
      for (const r of flat.rows) {
        if (!normalizedNames.has(r.category)) {
          anomalies.push(`The flat sheet has a category "${r.category}" (${r.rows} row(s), ${r.revenue}) that is a stray copy of a product's category, so its revenue is split away from the real one.`);
        }
      }
      const lists = await listCells(client, orgId);
      if (lists > 0) {
        anomalies.push(`${lists} row(s) list several products, prices and quantities in one cell, so their revenue can't be summed and is missing from the flat totals.`);
      }
      const total = (s: Side) => s.rows.reduce((sum, r) => sum + Math.round(Number(r.revenue) * 100), 0);
      const flatTotal = total(flat);
      const normalizedTotal = total(normalized);
      if (flatTotal !== normalizedTotal) {
        anomalies.push(
          `Total revenue differs: ${(flatTotal / 100).toFixed(2)} from the flat sheet versus ${(normalizedTotal / 100).toFixed(2)} from the normalized tables.`,
        );
      }
      return { comparison, question: "How much revenue did each product category bring in?", flat, normalized, anomalies };
    }
  }
}
