import type { ClientBase } from "pg";
import { z } from "zod";
import { REVENUE } from "./questions";

/**
 * get_sales_summary: totals for a date range, grouped by month, product or
 * customer, added up in Postgres so the model never has to page through orders
 * and add them itself.
 *
 * The same joins and revenue as answer_business_question's monthly_revenue,
 * top_products and best_customers (src/sales/questions.ts), with a date range
 * instead of a calendar year, and with the grand totals and the number of
 * groups alongside, so the model knows when it is only seeing the top few.
 */

export const GROUP_BY = ["month", "product", "customer"] as const;
export type GroupBy = (typeof GROUP_BY)[number];

export const SummaryRow = z.object({
  label: z.string().describe("The month (YYYY-MM), product name or customer name."),
  id: z
    .number()
    .int()
    .nullable()
    .describe("The product_id or customer_id, for use with other tools; null for months."),
  orders: z.number().int(),
  units: z.number().int(),
  revenue: z.string().describe("Decimal text."),
});
export type SummaryRow = z.infer<typeof SummaryRow>;

export const SalesSummary = z.object({
  group_by: z.enum(GROUP_BY),
  from: z.string().nullable(),
  to: z.string().nullable(),
  totals: z.object({
    orders: z.number().int(),
    units: z.number().int(),
    revenue: z.string().describe("Decimal text: every order in the range, not only the rows shown."),
  }),
  groups: z.number().int().describe("How many months, products or customers have sales in the range in all."),
  rows: z.array(SummaryRow),
});
export type SalesSummary = z.infer<typeof SalesSummary>;

// The order lines, joined to their orders (o) on the company too...
const LINES = `
  FROM orders AS o
  JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id`;

// ...kept to the caller's company and the date range: $1 company, $2 from, $3 to.
const IN_RANGE = `
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.ordered_on >= $2::date)
    AND ($3::date IS NULL OR o.ordered_on <= $3::date)`;

// What every group reports. count(*) OVER () counts the groups before LIMIT
// cuts them, so one query gives both the top rows and how many there are.
const MEASURES = `
  count(DISTINCT o.order_id)::int AS orders,
  sum(i.quantity)::int AS units,
  ${REVENUE}::text AS revenue,
  count(*) OVER ()::int AS groups`;

const GROUPS: Record<GroupBy, string> = {
  // The LATEST $4 months in the range; put back in calendar order below.
  month: `
    SELECT to_char(o.ordered_on, 'YYYY-MM') AS label, NULL::int AS id, ${MEASURES}
    ${LINES}
    ${IN_RANGE}
    GROUP BY 1
    ORDER BY 1 DESC
    LIMIT $4`,
  product: `
    SELECT p.name AS label, p.product_id AS id, ${MEASURES}
    ${LINES}
    JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
    ${IN_RANGE}
    GROUP BY p.product_id, p.name
    ORDER BY ${REVENUE} DESC, p.name
    LIMIT $4`,
  customer: `
    SELECT c.name AS label, c.customer_id AS id, ${MEASURES}
    ${LINES}
    JOIN customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    ${IN_RANGE}
    GROUP BY c.customer_id, c.name
    ORDER BY ${REVENUE} DESC, c.name
    LIMIT $4`,
};

export async function salesSummary(
  client: ClientBase,
  orgId: string,
  groupBy: GroupBy,
  range: { from: string | null; to: string | null },
  limit: number,
): Promise<SalesSummary> {
  const params = [orgId, range.from, range.to];
  const grouped = await client.query<SummaryRow & { groups: number }>(GROUPS[groupBy], [...params, limit]);

  const totals = await client.query<{ orders: number; units: number; revenue: string }>(
    `SELECT count(DISTINCT o.order_id)::int AS orders,
            coalesce(sum(i.quantity), 0)::int AS units,
            coalesce(${REVENUE}, 0)::text AS revenue
     ${LINES}
     ${IN_RANGE}`,
    params,
  );

  const rows = grouped.rows.map(({ label, id, orders, units, revenue }) => ({ label, id, orders, units, revenue }));
  // Months read best in calendar order.
  if (groupBy === "month") rows.reverse();

  return {
    group_by: groupBy,
    from: range.from,
    to: range.to,
    totals: totals.rows[0] ?? { orders: 0, units: 0, revenue: "0" },
    groups: grouped.rows[0]?.groups ?? 0,
    rows,
  };
}
