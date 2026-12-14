import { Buffer } from "node:buffer";
import type { ClientBase } from "pg";
import { z } from "zod";
import { REVENUE } from "./questions";

/**
 * list_orders: one page of the company's orders, newest first, with optional
 * filters.
 *
 * Paging uses a cursor, not an offset (book lesson 19.17). The cursor names
 * the last order on the page, as (ordered_on, order_id), and the next page
 * starts strictly after it in the same order. That stays correct when orders
 * are added between calls (an offset would skip or repeat rows), and costs the
 * same on page 50 as on page 1, because the (org_id, ordered_on) index finds
 * the starting point directly.
 *
 * The cursor is opaque to the model: base64url JSON it must pass back as it
 * is. It holds no company: the company always comes from the token, so a
 * cursor from another company's session only names a position, and every
 * query below still reads org_id = $1 (and row-level security, from phase 4).
 */

export const PAGE_MAX = 50;

/** One order on a page. Money is exact decimal text. */
export const OrderRow = z.object({
  order_ref: z.string(),
  ordered_on: z.string().describe("YYYY-MM-DD"),
  customer: z.string(),
  lines: z.number().int(),
  total: z.string().describe("What the customer paid for the whole order, as decimal text."),
});
export type OrderRow = z.infer<typeof OrderRow>;

export const OrderPage = z.object({
  orders: z.array(OrderRow),
  next_cursor: z
    .string()
    .nullable()
    .describe("Pass this as cursor to get the next page. null means this is the last page."),
  matching: z
    .number()
    .int()
    .nullable()
    .describe("How many orders match the filters in all, on the first page only (null on later pages)."),
});
export type OrderPage = z.infer<typeof OrderPage>;

export type OrderFilters = {
  from: string | null;
  to: string | null;
  customer: string | null;
  product: string | null;
};

const Cursor = z.object({
  v: z.literal(1),
  d: z.iso.date(),
  id: z.number().int().positive(),
});
type Cursor = z.infer<typeof Cursor>;

export function encodeCursor(cursor: Omit<Cursor, "v">): string {
  return Buffer.from(JSON.stringify({ v: 1, ...cursor })).toString("base64url");
}

/** The cursor's position, or null if it isn't one this tool gave out. */
export function decodeCursor(text: string): Cursor | null {
  try {
    const parsed = Cursor.safeParse(JSON.parse(Buffer.from(text, "base64url").toString("utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * A "contains" pattern for ILIKE. % and _ in the user's text are escaped, so
 * "50%" finds "50%" and not everything starting with 50.
 */
function contains(text: string | null): string | null {
  return text === null ? null : `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

// The filters every query shares. $1 company, $2 from, $3 to, $4 customer
// pattern, $5 product pattern.
const FILTERS = `
  o.org_id = $1
  AND ($2::date IS NULL OR o.ordered_on >= $2::date)
  AND ($3::date IS NULL OR o.ordered_on <= $3::date)
  AND ($4::text IS NULL OR c.name ILIKE $4 OR c.email ILIKE $4)
  AND ($5::text IS NULL OR EXISTS (
        SELECT 1
        FROM order_items AS fi
        JOIN products AS fp ON fp.org_id = fi.org_id AND fp.product_id = fi.product_id
        WHERE fi.org_id = o.org_id AND fi.order_id = o.order_id AND fp.name ILIKE $5))`;

export async function listOrders(
  client: ClientBase,
  orgId: string,
  filters: OrderFilters,
  page: { limit: number; after: Cursor | null },
): Promise<OrderPage> {
  const shared = [orgId, filters.from, filters.to, contains(filters.customer), contains(filters.product)];

  // One more row than asked for: if it comes back, there is a next page.
  const { rows } = await client.query<OrderRow & { order_id: number; sort_date: string }>(
    `WITH page AS (
       SELECT o.org_id, o.order_id, o.order_ref, o.ordered_on, c.name AS customer
       FROM orders AS o
       JOIN customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       WHERE ${FILTERS}
         AND ($6::date IS NULL OR (o.ordered_on, o.order_id) < ($6::date, $7::int))
       ORDER BY o.ordered_on DESC, o.order_id DESC
       LIMIT $8
     )
     SELECT p.order_id,
            p.order_ref,
            to_char(p.ordered_on, 'YYYY-MM-DD') AS ordered_on,
            to_char(p.ordered_on, 'YYYY-MM-DD') AS sort_date,
            p.customer,
            count(i.line_no)::int AS lines,
            coalesce(${REVENUE}, 0)::text AS total
     FROM page AS p
     LEFT JOIN order_items AS i ON i.org_id = p.org_id AND i.order_id = p.order_id
     GROUP BY p.order_id, p.order_ref, p.ordered_on, p.customer
     ORDER BY p.ordered_on DESC, p.order_id DESC`,
    [...shared, page.after?.d ?? null, page.after?.id ?? null, page.limit + 1],
  );

  const more = rows.length > page.limit;
  const shown = rows.slice(0, page.limit);
  const last = shown.at(-1);
  const next_cursor = more && last ? encodeCursor({ d: last.sort_date, id: last.order_id }) : null;

  // The total is only worth its query once, on the first page.
  let matching: number | null = null;
  if (page.after === null) {
    const count = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n
       FROM orders AS o
       JOIN customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       WHERE ${FILTERS}`,
      shared,
    );
    matching = count.rows[0]?.n ?? 0;
  }

  return {
    orders: shown.map(({ order_ref, ordered_on, customer, lines, total }) => ({ order_ref, ordered_on, customer, lines, total })),
    next_cursor,
    matching,
  };
}
