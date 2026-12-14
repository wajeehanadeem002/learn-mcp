import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { getTenant } from "../tenant";
import { forTenant } from "../db/client";
import { OrderOptions, orderOptions } from "../sales/order-options";
import { ORDER_FORM } from "../widgets";
import { databaseFailure, unknownFieldError } from "./errors";

export function registerOpenOrderForm(server: McpServer): void {
  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open the order form",
      description:
        "Shows the user an interactive order form for their company, where they pick a customer, products and " +
        "quantities themselves and place the order. " +
        "Use this when the user wants to place, enter or record a new order but hasn't given you every customer, " +
        "product and quantity, or asks for a form: for example 'I need to place an order', 'new order for Blue " +
        "Harbor' or 'open the order form'. " +
        "Not when the user has already given and confirmed the customer, every product and every quantity: call " +
        "create_order directly. The form calls create_order itself when the user submits it, so never call " +
        "create_order again for the same order. Not for looking at past orders: use list_orders. " +
        "Also returns the company's customers and products (up to 100 each, by name) with their ids and list prices " +
        "(in the company's currency), " +
        "so in an app that shows no forms you can use those ids with create_order.",
      inputSchema: z.strictObject({}, { error: unknownFieldError("open_order_form", "no arguments") }),
      outputSchema: OrderOptions,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: ORDER_FORM.uri } },
    },
    async () => {
      // The company comes from the verified token, never from the model.
      const tenant = getTenant();
      let options: OrderOptions;
      try {
        options = await forTenant(tenant, (client) => orderOptions(client, tenant.orgId), { readOnly: true });
      } catch (error) {
        return databaseFailure("load the customers and products for the order form", error);
      }
      return { content: [{ type: "text", text: summarize(options) }], structuredContent: options };
    },
  );
}

/**
 * The text a model reads, and all a client without MCP Apps gets: every id
 * create_order needs, next to its name.
 */
function summarize(o: OrderOptions): string {
  if (o.customers.length === 0 || o.products.length === 0) {
    return "This company has no customers or no products yet, so there is nothing to order. Tell the user.";
  }
  const cut = (shown: number, total: number, what: string) =>
    total > shown ? ` (the first ${shown} of ${total} ${what}, by name)` : "";
  const customers = o.customers.map((c) => `- ${c.name}, ${c.city} (customer_id ${c.id})`);
  const products = o.products.map((p) => `- ${p.name}${p.sku ? ` [${p.sku}]` : ""} (product_id ${p.id}), list price ${p.list_price}`);
  return (
    "Order form opened. The user can place the order in it, which calls create_order; if this app shows no form, " +
    "ask the user for the customer, products and quantities and call create_order with these ids.\n" +
    `Customers${cut(o.customers.length, o.customers_total, "customers")}:\n${customers.join("\n")}\n` +
    `Products${cut(o.products.length, o.products_total, "products")}:\n${products.join("\n")}`
  );
}
