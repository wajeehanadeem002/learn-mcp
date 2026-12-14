import type { ClientBase } from "pg";
import { z } from "zod";

/**
 * create_order: a new order and its lines, written in ONE transaction.
 *
 * The caller (the tool) runs this inside forTenant(..., { readOnly: false }),
 * which opens the transaction, sets the company and commits only if every
 * statement here succeeds. If anything fails, a missing product, a broken
 * constraint, a dropped connection, forTenant rolls back, so there is never
 * an order header without its lines (book lesson 19.17).
 *
 * The price: each line's unit_price is copied from products.list_price in the
 * same INSERT that writes the line. That is the copy step 5 kept on purpose:
 * the line records what this customer pays today, and a later price change
 * only changes list_price, never this order.
 */

/** The most lines one order can have. A draft has the same limit, so a full draft can be submitted. */
export const MAX_ORDER_LINES = 50;

export const NewOrderLine = z.object({
  product_id: z.number().int(),
  quantity: z.number().int(),
});
export type NewOrderLine = z.infer<typeof NewOrderLine>;

export type NewOrder = {
  customerId: number;
  orderedOn: string;
  lines: NewOrderLine[];
  /** The draft it was submitted from, if any. Only submitDraftOrder sets this. */
  draftId?: string;
};

export const CreatedOrder = z.object({
  order_ref: z.string().describe("The new order's reference, such as SO-2025-0125."),
  ordered_on: z.string().describe("YYYY-MM-DD"),
  customer: z.object({ id: z.number().int(), name: z.string() }),
  lines: z.array(
    z.object({
      line_no: z.number().int(),
      product_id: z.number().int(),
      product: z.string(),
      quantity: z.number().int(),
      unit_price: z.string().describe("Today's list price, copied onto the line. Decimal text."),
      amount: z.string().describe("quantity x unit_price, decimal text."),
    }),
  ),
  total: z.string().describe("The order's total, decimal text."),
});
export type CreatedOrder = z.infer<typeof CreatedOrder>;

/**
 * The customer or some products aren't in the caller's company. Thrown inside
 * the transaction, so forTenant rolls back, and turned into a tool error.
 *
 * It says the same thing whether a row doesn't exist at all or belongs to
 * another company, because both queries below only look in the caller's
 * company: an ID from another company is simply not found (book lesson 19.10).
 */
export class NotFoundInCompany extends Error {
  readonly customer: boolean;
  readonly productIds: number[];
  constructor(customer: boolean, productIds: number[]) {
    super("not found in this company");
    this.name = "NotFoundInCompany";
    this.customer = customer;
    this.productIds = productIds;
  }
}

/**
 * Looks up a customer and products in the caller's company and returns their
 * names, or throws NotFoundInCompany naming every id that isn't there. Leave
 * customerId out to check products only.
 */
export async function findInCompany(
  client: ClientBase,
  orgId: string,
  wanted: { customerId?: number; productIds: number[] },
): Promise<{ customerName: string | null; productNames: Map<number, string> }> {
  let customerName: string | null = null;
  if (wanted.customerId !== undefined) {
    const customer = await client.query<{ name: string }>(
      "SELECT name FROM customers WHERE org_id = $1 AND customer_id = $2",
      [orgId, wanted.customerId],
    );
    customerName = customer.rows[0]?.name ?? null;
  }
  const products = await client.query<{ product_id: number; name: string }>(
    "SELECT product_id, name FROM products WHERE org_id = $1 AND product_id = ANY($2::int[])",
    [orgId, wanted.productIds],
  );
  const productNames = new Map(products.rows.map((p) => [p.product_id, p.name]));
  const missing = wanted.productIds.filter((id) => !productNames.has(id));
  const noCustomer = wanted.customerId !== undefined && customerName === null;
  if (noCustomer || missing.length > 0) throw new NotFoundInCompany(noCustomer, missing);
  return { customerName, productNames };
}

/**
 * Makes everything that adds an order in one company take turns, until the
 * transaction ends. It is a transaction lock: COMMIT or ROLLBACK releases it,
 * and taking it twice in one transaction is harmless.
 */
async function lockNewOrders(client: ClientBase, orgId: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('order_ref:' || $1))", [orgId]);
}

export async function createOrder(client: ClientBase, orgId: string, order: NewOrder): Promise<CreatedOrder> {
  // 1. Check the customer and products exist in THIS company, before writing.
  const wanted = order.lines.map((l) => l.product_id);
  const { customerName, productNames } = await findInCompany(client, orgId, {
    customerId: order.customerId,
    productIds: wanted,
  });

  // 2. The next reference for this company and year, SO-YYYY-NNNN. The lock
  // makes two orders created at the same moment wait for each other here,
  // so they can't both read the same "highest so far" and take one number.
  await lockNewOrders(client, orgId);
  const year = order.orderedOn.slice(0, 4);
  const last = await client.query<{ n: number | null }>(
    `SELECT max(substring(order_ref FROM '^SO-[0-9]{4}-([0-9]+)$')::int) AS n
     FROM orders WHERE org_id = $1 AND order_ref LIKE 'SO-' || $2 || '-%'`,
    [orgId, year],
  );
  const orderRef = `SO-${year}-${String((last.rows[0]?.n ?? 0) + 1).padStart(4, "0")}`;

  // 3. The order header. order_id comes from the table's identity column.
  const header = await client.query<{ order_id: number }>(
    `INSERT INTO orders (org_id, order_ref, customer_id, ordered_on, draft_id)
     VALUES ($1, $2, $3, $4::date, $5::uuid)
     RETURNING order_id`,
    [orgId, orderRef, order.customerId, order.orderedOn, order.draftId ?? null],
  );
  const orderId = header.rows[0]!.order_id;

  // 4. Every line in one INSERT, numbered in the order given, each priced at
  // the product's list_price at this moment.
  const inserted = await client.query<{ line_no: number; product_id: number; quantity: number; unit_price: string; amount: string }>(
    `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
     SELECT $1, $2, l.line_no, p.product_id, l.quantity, p.list_price
     FROM unnest($3::int[], $4::int[]) WITH ORDINALITY AS l (product_id, quantity, line_no)
     JOIN products AS p ON p.org_id = $1 AND p.product_id = l.product_id
     RETURNING line_no::int, product_id, quantity, unit_price::text, (quantity * unit_price)::text AS amount`,
    [orgId, orderId, wanted, order.lines.map((l) => l.quantity)],
  );
  if (inserted.rows.length !== order.lines.length) {
    // Can't happen after step 1 in the same transaction; if it ever does,
    // throwing rolls the header back too.
    throw new Error(`Expected ${order.lines.length} order lines, wrote ${inserted.rows.length}.`);
  }

  const total = await client.query<{ total: string }>(
    "SELECT sum(quantity * unit_price)::text AS total FROM order_items WHERE org_id = $1 AND order_id = $2",
    [orgId, orderId],
  );

  return {
    order_ref: orderRef,
    ordered_on: order.orderedOn,
    customer: { id: order.customerId, name: customerName! },
    lines: inserted.rows
      .sort((a, b) => a.line_no - b.line_no)
      .map((l) => ({ ...l, product: productNames.get(l.product_id)! })),
    total: total.rows[0]!.total,
  };
}

/**
 * submit_draft: saves a draft as an order, once. If this draft is already an
 * order (its first submit was saved, but the reply never arrived), returns
 * that order and writes nothing.
 *
 * The lock comes BEFORE the check. Without it, two submits of one draft at the
 * same moment would both find nothing and both insert. With it, the second
 * waits until the first has committed, then sees its order.
 */
export async function submitDraftOrder(
  client: ClientBase,
  orgId: string,
  order: NewOrder & { draftId: string },
): Promise<{ order: CreatedOrder; alreadySaved: boolean }> {
  await lockNewOrders(client, orgId);
  const saved = await orderFromDraft(client, orgId, order.draftId);
  if (saved) return { order: saved, alreadySaved: true };
  return { order: await createOrder(client, orgId, order), alreadySaved: false };
}

/** The order a draft became, as it was saved, or null if it hasn't become one. */
export async function orderFromDraft(client: ClientBase, orgId: string, draftId: string): Promise<CreatedOrder | null> {
  const header = await client.query<{ order_id: number; order_ref: string; ordered_on: string; customer_id: number; customer: string }>(
    `SELECT o.order_id, o.order_ref, o.ordered_on::text AS ordered_on, o.customer_id, c.name AS customer
     FROM orders AS o
     JOIN customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     WHERE o.org_id = $1 AND o.draft_id = $2::uuid`,
    [orgId, draftId],
  );
  const order = header.rows[0];
  if (!order) return null;
  const lines = await client.query<CreatedOrder["lines"][number] & { total: string }>(
    `SELECT i.line_no::int, i.product_id, p.name AS product, i.quantity, i.unit_price::text AS unit_price,
            (i.quantity * i.unit_price)::text AS amount, (sum(i.quantity * i.unit_price) OVER ())::text AS total
     FROM order_items AS i
     JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
     WHERE i.org_id = $1 AND i.order_id = $2
     ORDER BY i.line_no`,
    [orgId, order.order_id],
  );
  return {
    order_ref: order.order_ref,
    ordered_on: order.ordered_on,
    customer: { id: order.customer_id, name: order.customer },
    lines: lines.rows.map(({ total: _, ...line }) => line),
    total: lines.rows[0]!.total,
  };
}
