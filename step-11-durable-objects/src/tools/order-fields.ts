import { z } from "zod";
import type { CreatedOrder, NotFoundInCompany } from "../sales/create-order";
import { toolError, type ToolError, unknownFieldError } from "./errors";

/**
 * The rules for an order's fields, written once for create_order and the draft
 * tools, so a draft can't hold something create_order would refuse.
 */

export const MAX_QUANTITY = 10_000;

export const idField = (name: string) =>
  z
    .number({ error: `${name} must be a whole number: an id from get_sales_summary or answer_business_question.` })
    .int(`${name} must be a whole number.`)
    .positive(`${name} must be a positive id.`);

/** One { product_id, quantity }. A draft allows 0, which takes the product off it. */
export function orderLine({ minQuantity }: { minQuantity: 0 | 1 }) {
  return z.strictObject(
    {
      product_id: idField("product_id").describe("The product's id, from open_order_form or get_sales_summary with group_by product."),
      quantity: z
        .number({ error: `quantity must be a whole number from ${minQuantity} to ${MAX_QUANTITY}.` })
        .int("quantity must be a whole number of units.")
        .min(minQuantity, `quantity must be at least ${minQuantity}.`)
        .max(MAX_QUANTITY, `quantity can be at most ${MAX_QUANTITY}. Check the amount with the user.`)
        .describe(
          minQuantity === 0
            ? `The TOTAL units of this product the draft should have, 1 to ${MAX_QUANTITY}, or 0 to take it off the draft.`
            : `Units of this product, 1 to ${MAX_QUANTITY}.`,
        ),
    },
    { error: unknownFieldError("each order line", "product_id and quantity (the price comes from the catalog)") },
  );
}

/** Today's date, YYYY-MM-DD, in UTC like the database. */
export const today = () => new Date().toISOString().slice(0, 10);

/** Each product once. `outcome` ends the message, such as "Nothing was created." */
export function checkRepeatedProducts(lines: { product_id: number }[], outcome: string): ToolError | null {
  const seen = new Set<number>();
  const repeated = new Set<number>();
  for (const { product_id } of lines) {
    if (seen.has(product_id)) repeated.add(product_id);
    seen.add(product_id);
  }
  if (repeated.size === 0) return null;
  return toolError(
    `product_id ${[...repeated].join(", ")} appears on more than one line. Put each product on one line with its total quantity. ${outcome}`,
  );
}

/** An order can't be dated in the future, or before 2000. */
export function checkOrderDate(date: string, outcome: string): ToolError | null {
  if (date > today()) {
    return toolError(`ordered_on (${date}) is in the future. Use today (${today()}) or an earlier date. ${outcome}`);
  }
  if (date < "2000-01-01") {
    return toolError(`ordered_on (${date}) is before 2000. Check the date with the user. ${outcome}`);
  }
  return null;
}

/**
 * The same words whether an id doesn't exist or belongs to another company:
 * telling those apart would tell the caller which ids other companies use.
 */
export function notFoundError(error: NotFoundInCompany, outcome: string): ToolError {
  const what = [
    ...(error.customer ? ["the customer_id"] : []),
    ...(error.productIds.length ? [`product_id ${error.productIds.join(", ")}`] : []),
  ].join(" and ");
  return toolError(
    `${outcome}: ${what} isn't in this company's records. ` +
      "Look the ids up with get_sales_summary (group_by customer or product) and try again with ids from there.",
  );
}

/** A saved order in words. Ids too, so a follow-up ("the same again next week") can reuse them. */
export function orderText(order: CreatedOrder): string {
  const lines = order.lines.map((l) => `- ${l.quantity} x ${l.product} (product_id ${l.product_id}) at ${l.unit_price} = ${l.amount}`);
  return (
    `${order.order_ref} for ${order.customer.name} (customer_id ${order.customer.id}) ` +
    `on ${order.ordered_on}, total ${order.total}:\n${lines.join("\n")}`
  );
}
