import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenant } from "../tenant";
import { forTenant } from "../db/client";
import { CreatedOrder, createOrder, MAX_ORDER_LINES, NotFoundInCompany } from "../sales/create-order";
import { databaseFailure, unknownFieldError } from "./errors";
import { dateField } from "./fields";
import { checkOrderDate, checkRepeatedProducts, idField, notFoundError, orderLine, orderText, today } from "./order-fields";
import { checkWriteLimit } from "./write-limit";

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
        "open_order_form instead, which shows a form. If the user is building the order up over several messages, use " +
        "add_to_draft and submit_draft instead. customer_id and each product_id are ids from open_order_form, get_sales_summary (group_by " +
        "customer or product) or answer_business_question (products_never_sold lists products nobody has bought yet); " +
        "never guess one. ordered_on is the order date, YYYY-MM-DD, today or earlier; omit it " +
        "for today. Each product may appear once, with its total quantity. " +
        "This adds a new order every time it runs: if a call fails, check with list_orders before trying again, so " +
        "the user doesn't get the order twice.",
      inputSchema: z.strictObject(
        {
          customer_id: idField("customer_id").describe("The customer's id, from open_order_form or get_sales_summary with group_by customer."),
          ordered_on: dateField("ordered_on", "The order date, YYYY-MM-DD, not in the future. Omit for today."),
          lines: z
            .array(orderLine({ minQuantity: 1 }), { error: "lines must be a list of { product_id, quantity }." })
            .min(1, "lines must have at least one product.")
            .max(MAX_ORDER_LINES, `An order can have at most ${MAX_ORDER_LINES} lines.`)
            .describe(`The products and quantities, 1 to ${MAX_ORDER_LINES} lines, each product once.`),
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
      // The company comes from the verified token, never from the model.
      const tenant = getTenant();
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;

      // Checks Zod can't express on one field: each product once, no future date.
      const date = ordered_on ?? today();
      const problem = checkRepeatedProducts(lines, "Nothing was created.") ?? checkOrderDate(date, "Nothing was created.");
      if (problem) return problem;

      const { orgId } = tenant;
      let created: CreatedOrder;
      try {
        created = await forTenant(tenant, (client) => createOrder(client, orgId, { customerId: customer_id, orderedOn: date, lines }), {
          readOnly: false,
        });
      } catch (error) {
        if (error instanceof NotFoundInCompany) return notFoundError(error, "No order was created");
        return databaseFailure("create the order", error);
      }

      return { content: [{ type: "text", text: `Created order ${orderText(created)}` }], structuredContent: created };
    },
  );
}
