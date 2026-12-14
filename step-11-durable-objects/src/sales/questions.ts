import type { ClientBase } from "pg";
import { z } from "zod";

/**
 * The ten business questions answer_business_question can answer.
 *
 * Each one is a FIXED query written and reviewed here. The model only picks a
 * question by name and may pass a year and a limit; it never writes SQL. The
 * values it passes, and the caller's company, go to Postgres as parameters
 * ($1, $2, $3), never pasted into the SQL text, so nothing the model sends can
 * change what a query does.
 *
 * Every query:
 *   - reads only the caller's company: $1 is the org_id from the verified
 *     token, and every table in every join is matched on org_id too;
 *   - filters to one calendar year when $2 is given, or all years when it's null;
 *   - returns money as exact decimal text ("4532.00"), counts as numbers, and
 *     dates as 'YYYY-MM-DD' text (a JavaScript Date would shift with the
 *     server's time zone).
 */

export const QUESTION_NAMES = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "repeat_customers",
  "products_never_sold",
  "largest_orders",
  "price_changes",
] as const;

export type QuestionName = (typeof QUESTION_NAMES)[number];

type Question = {
  /** One line for the model, listed in the tool description. */
  summary: string;
  columns: string[];
  /** True if the SQL uses $3, the row limit. */
  usesLimit: boolean;
  sql: string;
};

/**
 * Revenue: what customers actually paid, line by line. Shared with list_orders
 * and get_sales_summary so every tool adds money up the same way. `i` is
 * order_items.
 */
export const REVENUE = "sum(i.quantity * i.unit_price)";

// "In the chosen year, or in every year": $2 is the year or null.
const IN_YEAR = `($2::int IS NULL OR (o.ordered_on >= make_date($2::int, 1, 1) AND o.ordered_on < make_date($2::int + 1, 1, 1)))`;

const QUESTIONS: Record<QuestionName, Question> = {
  monthly_revenue: {
    summary: "revenue and number of orders for each month",
    columns: ["month", "orders", "revenue"],
    usesLimit: false,
    sql: `
      SELECT to_char(o.ordered_on, 'YYYY-MM') AS month,
             count(DISTINCT o.order_id)::int AS orders,
             ${REVENUE}::text AS revenue
      FROM orders AS o
      JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1 AND ${IN_YEAR}
      GROUP BY 1
      ORDER BY 1`,
  },

  top_products: {
    summary: "the best-selling products by revenue, with units sold",
    columns: ["product", "product_id", "category", "units", "revenue"],
    usesLimit: true,
    sql: `
      SELECT p.name AS product,
             p.product_id,
             g.name AS category,
             sum(i.quantity)::int AS units,
             ${REVENUE}::text AS revenue
      FROM order_items AS i
      JOIN orders AS o     ON o.org_id = i.org_id AND o.order_id = i.order_id
      JOIN products AS p   ON p.org_id = i.org_id AND p.product_id = i.product_id
      JOIN categories AS g ON g.org_id = p.org_id AND g.category_id = p.category_id
      WHERE i.org_id = $1 AND ${IN_YEAR}
      GROUP BY p.product_id, p.name, g.name
      ORDER BY ${REVENUE} DESC, p.name
      LIMIT $3`,
  },

  best_customers: {
    summary: "the customers who spent the most, with their number of orders",
    columns: ["customer", "customer_id", "city", "orders", "revenue"],
    usesLimit: true,
    sql: `
      SELECT c.name AS customer,
             c.customer_id,
             c.city,
             count(DISTINCT o.order_id)::int AS orders,
             ${REVENUE}::text AS revenue
      FROM customers AS c
      JOIN orders AS o      ON o.org_id = c.org_id AND o.customer_id = c.customer_id
      JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE c.org_id = $1 AND ${IN_YEAR}
      GROUP BY c.customer_id, c.name, c.city
      ORDER BY ${REVENUE} DESC, c.name
      LIMIT $3`,
  },

  revenue_by_category: {
    summary: "revenue, units and share of total revenue for each product category",
    columns: ["category", "units", "revenue", "share_percent"],
    usesLimit: false,
    sql: `
      SELECT g.name AS category,
             sum(i.quantity)::int AS units,
             ${REVENUE}::text AS revenue,
             round(100 * ${REVENUE} / sum(${REVENUE}) OVER (), 1)::text AS share_percent
      FROM order_items AS i
      JOIN orders AS o     ON o.org_id = i.org_id AND o.order_id = i.order_id
      JOIN products AS p   ON p.org_id = i.org_id AND p.product_id = i.product_id
      JOIN categories AS g ON g.org_id = p.org_id AND g.category_id = p.category_id
      WHERE i.org_id = $1 AND ${IN_YEAR}
      GROUP BY g.category_id, g.name
      ORDER BY ${REVENUE} DESC, g.name`,
  },

  revenue_by_city: {
    summary: "revenue and number of customers for each city (the customer's current city)",
    columns: ["city", "customers", "orders", "revenue"],
    usesLimit: false,
    sql: `
      SELECT c.city,
             count(DISTINCT c.customer_id)::int AS customers,
             count(DISTINCT o.order_id)::int AS orders,
             ${REVENUE}::text AS revenue
      FROM customers AS c
      JOIN orders AS o      ON o.org_id = c.org_id AND o.customer_id = c.customer_id
      JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE c.org_id = $1 AND ${IN_YEAR}
      GROUP BY c.city
      ORDER BY ${REVENUE} DESC, c.city`,
  },

  average_order_value: {
    summary: "the number of orders, total revenue and average revenue per order",
    columns: ["orders", "revenue", "average_order_value"],
    usesLimit: false,
    // Total each order first, then average the order totals.
    sql: `
      WITH order_totals AS (
        SELECT o.order_id, ${REVENUE} AS total
        FROM orders AS o
        JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
        WHERE o.org_id = $1 AND ${IN_YEAR}
        GROUP BY o.order_id
      )
      SELECT count(*)::int AS orders,
             coalesce(sum(total), 0)::text AS revenue,
             coalesce(round(avg(total), 2), 0)::text AS average_order_value
      FROM order_totals`,
  },

  repeat_customers: {
    summary: "customers who ordered more than once, with their first and last order dates",
    columns: ["customer", "customer_id", "orders", "first_order", "last_order"],
    usesLimit: true,
    sql: `
      SELECT c.name AS customer,
             c.customer_id,
             count(*)::int AS orders,
             to_char(min(o.ordered_on), 'YYYY-MM-DD') AS first_order,
             to_char(max(o.ordered_on), 'YYYY-MM-DD') AS last_order
      FROM customers AS c
      JOIN orders AS o ON o.org_id = c.org_id AND o.customer_id = c.customer_id
      WHERE c.org_id = $1 AND ${IN_YEAR}
      GROUP BY c.customer_id, c.name
      HAVING count(*) > 1
      ORDER BY count(*) DESC, c.name
      LIMIT $3`,
  },

  products_never_sold: {
    summary: "products in the catalog with no sales (in the chosen year, if one is given)",
    columns: ["product", "product_id", "category", "list_price"],
    usesLimit: false,
    sql: `
      SELECT p.name AS product, p.product_id, g.name AS category, p.list_price::text AS list_price
      FROM products AS p
      JOIN categories AS g ON g.org_id = p.org_id AND g.category_id = p.category_id
      WHERE p.org_id = $1
        AND NOT EXISTS (
          SELECT 1
          FROM order_items AS i
          JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
          WHERE i.org_id = p.org_id AND i.product_id = p.product_id AND ${IN_YEAR}
        )
      ORDER BY g.name, p.name`,
  },

  largest_orders: {
    summary: "the biggest orders by total value",
    columns: ["order_ref", "ordered_on", "customer", "lines", "total"],
    usesLimit: true,
    sql: `
      SELECT o.order_ref,
             to_char(o.ordered_on, 'YYYY-MM-DD') AS ordered_on,
             c.name AS customer,
             count(*)::int AS lines,
             ${REVENUE}::text AS total
      FROM orders AS o
      JOIN customers AS c   ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1 AND ${IN_YEAR}
      GROUP BY o.order_id, o.order_ref, o.ordered_on, c.name
      ORDER BY ${REVENUE} DESC, o.order_ref
      LIMIT $3`,
  },

  price_changes: {
    summary: "products sold at a price different from today's list price, with the prices actually paid",
    columns: ["product", "product_id", "list_price", "prices_paid", "lines_at_other_prices"],
    usesLimit: false,
    // order_items.unit_price is the price at the time of sale, kept on purpose,
    // which is what makes this question answerable at all.
    sql: `
      SELECT p.name AS product,
             p.product_id,
             p.list_price::text AS list_price,
             string_agg(DISTINCT i.unit_price::text, ', ' ORDER BY i.unit_price::text) AS prices_paid,
             count(*) FILTER (WHERE i.unit_price <> p.list_price)::int AS lines_at_other_prices
      FROM products AS p
      JOIN order_items AS i ON i.org_id = p.org_id AND i.product_id = p.product_id
      JOIN orders AS o      ON o.org_id = i.org_id AND o.order_id = i.order_id
      WHERE p.org_id = $1 AND ${IN_YEAR}
      GROUP BY p.product_id, p.name, p.list_price
      HAVING count(*) FILTER (WHERE i.unit_price <> p.list_price) > 0
      ORDER BY p.name`,
  },
};

/** One cell of a result: text (names, dates, money), a whole number, or empty. */
export const Cell = z.union([z.string(), z.number(), z.null()]);

export const QuestionAnswer = z.object({
  question: z.enum(QUESTION_NAMES),
  year: z.number().int().nullable().describe("The calendar year the answer covers, or null for all years."),
  columns: z.array(z.string()).describe("The column names, in order."),
  rows: z.array(z.record(z.string(), Cell)).describe("One object per row, keyed by column name. Money is decimal text."),
});
export type QuestionAnswer = z.infer<typeof QuestionAnswer>;

/** The list the tool description shows the model: "name: what it answers". */
export function questionMenu(): string {
  return QUESTION_NAMES.map((name) => `${name} (${QUESTIONS[name].summary})`).join("; ");
}

export async function answerQuestion(
  client: ClientBase,
  orgId: string,
  question: QuestionName,
  options: { year: number | null; limit: number },
): Promise<QuestionAnswer> {
  const { sql, usesLimit, columns } = QUESTIONS[question];
  // Postgres refuses extra parameters, so send $3 only to the queries that use it.
  const params = usesLimit ? [orgId, options.year, options.limit] : [orgId, options.year];
  const { rows } = await client.query<Record<string, string | number | null>>(sql, params);
  return { question, year: options.year, columns, rows };
}
