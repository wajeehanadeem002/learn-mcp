import type { ClientBase } from "pg";
import { z } from "zod";
import type { Draft } from "../state/user-state";

/**
 * A draft as the user sees it. The UserState object keeps only ids and
 * quantities, so the names and prices are read from Neon every time, in the
 * caller's company: a draft always shows today's prices, which are what the
 * order will charge.
 */
export const DraftView = z.object({
  has_draft: z.boolean().describe("false if the user has no draft: everything else is then empty."),
  customer: z.object({ id: z.number().int(), name: z.string() }).nullable().describe("null until a customer is chosen."),
  ordered_on: z.string().nullable().describe("YYYY-MM-DD, or null for the day the draft is submitted."),
  lines: z.array(
    z.object({
      product_id: z.number().int(),
      product: z.string(),
      quantity: z.number().int(),
      unit_price: z.string().describe("Today's list price, decimal text."),
      amount: z.string().describe("quantity x unit_price, decimal text."),
    }),
  ),
  total: z.string().describe("The total at today's prices, decimal text."),
  still_needed: z.array(z.string()).describe("What the draft needs before it can be submitted. Empty means it is ready."),
  submit_unfinished: z
    .boolean()
    .describe("true if a submit never got a clear answer. The draft is locked: call submit_draft again, which can't create a second order."),
});
export type DraftView = z.infer<typeof DraftView>;

const NO_DRAFT: DraftView = {
  has_draft: false,
  customer: null,
  ordered_on: null,
  lines: [],
  total: "0.00",
  still_needed: ["a customer", "at least one product"],
  submit_unfinished: false,
};

export async function viewDraft(client: ClientBase, orgId: string, draft: Draft | null): Promise<DraftView> {
  if (!draft) return NO_DRAFT;

  const customer =
    draft.customerId === null
      ? undefined
      : (
          await client.query<{ id: number; name: string }>(
            "SELECT customer_id AS id, name FROM customers WHERE org_id = $1 AND customer_id = $2",
            [orgId, draft.customerId],
          )
        ).rows[0];

  // LEFT JOIN: a product deleted from the catalog since it was added still
  // shows, so the user can see what to take off. Postgres does the sums.
  const { rows } = await client.query<{
    product_id: number; product: string | null; quantity: number; unit_price: string | null; amount: string | null; total: string;
  }>(
    `SELECT l.product_id, p.name AS product, l.quantity, p.list_price::text AS unit_price,
            (l.quantity * p.list_price)::text AS amount,
            coalesce(sum(l.quantity * p.list_price) OVER (), 0.00)::text AS total
     FROM unnest($2::int[], $3::int[]) WITH ORDINALITY AS l (product_id, quantity, line_no)
     LEFT JOIN products AS p ON p.org_id = $1 AND p.product_id = l.product_id
     ORDER BY l.line_no`,
    [orgId, draft.lines.map((l) => l.productId), draft.lines.map((l) => l.quantity)],
  );
  const gone = rows.filter((r) => r.product === null).map((r) => r.product_id);

  return {
    has_draft: true,
    customer: customer ?? null,
    ordered_on: draft.orderedOn,
    lines: rows.map((r) => ({
      product_id: r.product_id,
      product: r.product ?? "(no longer in the catalog)",
      quantity: r.quantity,
      unit_price: r.unit_price ?? "0.00",
      amount: r.amount ?? "0.00",
    })),
    total: rows[0]?.total ?? "0.00",
    still_needed: [
      ...(customer ? [] : ["a customer"]),
      ...(rows.length > 0 ? [] : ["at least one product"]),
      ...gone.map((id) => `product_id ${id} taken off: it is no longer in the catalog`),
    ],
    submit_unfinished: draft.submitting,
  };
}
