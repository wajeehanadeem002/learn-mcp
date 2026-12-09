import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenant } from "../tenant";
import { forTenant } from "../db/client";
import { CreatedOrder, createOrder, NotFoundInCompany } from "../sales/create-order";
import { databaseFailure, toolError, unknownFieldError } from "./errors";
import { dateField } from "./fields";

const MAX_LINES = 50;
const MAX_QUANTITY = 10_000;

const id = (name: string) =>
  z
    .number({ error: `${name} must be a whole number: an id from get_sales_summary or answer_business_question.` })
    .int(`${name} must be a whole number.`)
    .positive(`${name} must be a positive id.`);

export function registerCreateOrder(server: McpServer): void {
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new sales order for the user's company: one customer and 1 to 50 order lines, each a product and a " +
        "quantity. Each line is priced at the product's current list price, which the order keeps even if the price " +
        "changes later. Prices and the total are in the company's currency. The order gets the next reference, such as SO-2025-0125. " +
        "Use this only when the user clearly asks to record or place an order and has confirmed the customer, the " +
        "products and the quantities. If anything is missing, or the user would rather pick them, call " +
        "open_order_form instead, which shows a form. customer_id and each product_id are ids from open_order_form, get_sales_summary (group_by " +
        "customer or product) or answer_business_question (products_never_sold lists products nobody has bought yet); " +
        "never guess one. ordered_on is the order date, YYYY-MM-DD, today or earlier; omit it " +
        "for today. Each product may appear once, with its total quantity. " +
        "This adds a new order every time it runs: if a call fails, check with list_orders before trying again, so " +
        "the user doesn't get the order twice.",
      inputSchema: z.strictObject(
        {
          customer_id: id("customer_id").describe("The customer's id, from open_order_form or get_sales_summary with group_by customer."),
          ordered_on: dateField("ordered_on", "The order date, YYYY-MM-DD, not in the future. Omit for today."),
          lines: z
            .array(
              z.strictObject(
                {
                  product_id: id("product_id").describe("The product's id, from open_order_form or get_sales_summary with group_by product."),
                  quantity: z
                    .number({ error: `quantity must be a whole number from 1 to ${MAX_QUANTITY}.` })
                    .int("quantity must be a whole number of units.")
                    .min(1, "quantity must be at least 1.")
                    .max(MAX_QUANTITY, `quantity can be at most ${MAX_QUANTITY}. Check the amount with the user.`)
                    .describe(`Units of this product, 1 to ${MAX_QUANTITY}.`),
                },
                { error: unknownFieldError("each order line", "product_id and quantity (the price comes from the catalog)") },
              ),
              { error: "lines must be a list of { product_id, quantity }." },
            )
            .min(1, "lines must have at least one product.")
            .max(MAX_LINES, `An order can have at most ${MAX_LINES} lines.`)
            .describe(`The products and quantities, 1 to ${MAX_LINES} lines, each product once.`),
        },
        { error: unknownFieldError("create_order", "customer_id, ordered_on and lines") },
      ),
      outputSchema: CreatedOrder,
      // It writes, so it isn't read-only. It only ADDS an order and changes or
      // removes nothing that exists, so it isn't destructive. Running it twice
      // makes two orders, so it isn't idempotent. It touches only this
      // server's own database, so it isn't open-world.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customer_id, ordered_on, lines }) => {
      // Checks Zod can't express on one field: each product once, no future date.
      const seen = new Set<number>();
      const repeated = new Set<number>();
      for (const { product_id } of lines) {
        if (seen.has(product_id)) repeated.add(product_id);
        seen.add(product_id);
      }
      if (repeated.size > 0) {
        return toolError(
          `product_id ${[...repeated].join(", ")} appears on more than one line. Put each product on one line with its total quantity. Nothing was created.`,
        );
      }
      const today = new Date().toISOString().slice(0, 10); // UTC, like the database
      const date = ordered_on ?? today;
      if (date > today) {
        return toolError(`ordered_on (${date}) is in the future. Use today (${today}) or an earlier date. Nothing was created.`);
      }
      if (date < "2000-01-01") {
        return toolError(`ordered_on (${date}) is before 2000. Check the date with the user. Nothing was created.`);
      }

      // The company comes from the verified token, never from the model.
      const tenant = getTenant();
      const { orgId } = tenant;
      let created: CreatedOrder;
      try {
        created = await forTenant(tenant, (client) => createOrder(client, orgId, { customerId: customer_id, orderedOn: date, lines }), {
          readOnly: false,
        });
      } catch (error) {
        if (error instanceof NotFoundInCompany) return notFound(error);
        return databaseFailure("create the order", error);
      }

      // Ids in the text too, so a follow-up ("the same again next week") can reuse them.
      const lineText = created.lines.map(
        (l) => `- ${l.quantity} x ${l.product} (product_id ${l.product_id}) at ${l.unit_price} = ${l.amount}`,
      );
      const text =
        `Created order ${created.order_ref} for ${created.customer.name} (customer_id ${created.customer.id}) ` +
        `on ${created.ordered_on}, total ${created.total}:\n` +
        lineText.join("\n");
      return { content: [{ type: "text", text }], structuredContent: created };
    },
  );
}

/**
 * The same words whether an id doesn't exist or belongs to another company:
 * telling those apart would tell the caller which ids other companies use.
 */
function notFound(error: NotFoundInCompany) {
  const what = [
    ...(error.customer ? ["the customer_id"] : []),
    ...(error.productIds.length ? [`product_id ${error.productIds.join(", ")}`] : []),
  ].join(" and ");
  return toolError(
    `No order was created: ${what} isn't in this company's records. ` +
      "Look the ids up with get_sales_summary (group_by customer or product) and try again with ids from there.",
  );
}
