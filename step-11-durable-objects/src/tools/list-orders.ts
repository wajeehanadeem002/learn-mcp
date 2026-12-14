import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { getTenant } from "../tenant";
import { forTenant } from "../db/client";
import { decodeCursor, listOrders, OrderPage, PAGE_MAX } from "../sales/orders";
import { ORDERS_TABLE } from "../widgets";
import { databaseFailure, toolError, unknownFieldError } from "./errors";
import { checkRange, dateField, searchField } from "./fields";

export function registerListOrders(server: McpServer): void {
  // registerAppTool is registerTool plus the MCP Apps link to a screen
  // (_meta.ui.resourceUri). Everything else about the tool is unchanged.
  registerAppTool(
    server,
    "list_orders",
    {
      title: "Show orders",
      // How the model picks a screen: the first sentence says what the user
      // will see, then when to use it, then which tool to use instead.
      description:
        "Shows the user's company's individual orders in an interactive orders table, newest first, one page at a " +
        "time: each order's reference, date, customer, number of lines and total. The user can load more pages in the table. " +
        "Use this when the user wants to see, find, check or browse orders one by one, for example 'show me last " +
        "month's orders', 'orders from Blue Harbor in March', 'did anyone order a Desk Lamp this week?' or 'list " +
        "recent orders'. " +
        "Not for totals, trends or rankings ('how much did we sell', 'top customers', 'sales by month'): use " +
        "get_sales_summary, which adds up in the database and shows a chart; never page through orders to add them " +
        "yourself. Not for placing an order: use open_order_form. " +
        "All filters are optional and combine: from and to are dates (inclusive), customer matches part of a customer's " +
        "name or email, product matches part of the name of any product in the order. " +
        `limit is the page size, 1 to ${PAGE_MAX}, default 20. ` +
        "Totals are exact decimal text in the company's currency (get_company_settings says which). " +
        "If there are more orders, the reply gives a cursor (next_cursor): call again with the same filters and cursor " +
        "set to that exact text. " +
        "Only fetch further pages if the user needs them. matching (first page only) says how many orders match in all.",
      inputSchema: z.strictObject(
        {
          from: dateField("from", "Earliest order date to include, YYYY-MM-DD. Omit for no lower bound."),
          to: dateField("to", "Latest order date to include, YYYY-MM-DD. Omit for no upper bound."),
          customer: searchField("customer", "Part of the customer's name or email, any case, such as 'harbor'."),
          product: searchField("product", "Part of a product name, any case, such as 'lamp'. Matches orders containing it."),
          limit: z
            .number({ error: `limit must be a whole number from 1 to ${PAGE_MAX}, or omitted for 20.` })
            .int(`limit must be a whole number from 1 to ${PAGE_MAX}.`)
            .min(1, "limit must be at least 1.")
            .max(PAGE_MAX, `limit can be at most ${PAGE_MAX}. Page with next_cursor for more.`)
            .default(20)
            .describe(`Orders per page, 1 to ${PAGE_MAX}. Defaults to 20.`),
          cursor: z
            .string({ error: "cursor must be the next_cursor text from a previous list_orders call." })
            .max(200, "cursor is too long: pass next_cursor exactly as list_orders returned it.")
            .optional()
            .describe("next_cursor from the previous page, exactly as returned. Omit for the first page."),
        },
        { error: unknownFieldError("list_orders", "from, to, customer, product, limit and cursor") },
      ),
      outputSchema: OrderPage,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: ORDERS_TABLE.uri } },
    },
    async ({ from, to, customer, product, limit, cursor }) => {
      const rangeError = checkRange(from, to);
      if (rangeError) return rangeError;

      const after = cursor === undefined ? null : decodeCursor(cursor);
      if (cursor !== undefined && after === null) {
        return toolError(
          "cursor isn't one list_orders gave out. Pass next_cursor exactly as it was returned, or leave cursor out to start from the first page.",
        );
      }

      // The company comes from the verified token, never from the model.
      const tenant = getTenant();
      const { orgId } = tenant;
      const filters = { from: from ?? null, to: to ?? null, customer: customer ?? null, product: product ?? null };
      let page: OrderPage;
      try {
        page = await forTenant(tenant, (client) => listOrders(client, orgId, filters, { limit, after }), {
          readOnly: true,
        });
      } catch (error) {
        return databaseFailure("list the orders", error);
      }

      return { content: [{ type: "text", text: summarize(page, cursor !== undefined) }], structuredContent: page };
    },
  );
}

/**
 * The text a model reads. Some clients (Claude chat, for one) show the model
 * only this text, not structuredContent, so the text must be enough to page
 * on its own: every order on the page, and the cursor's actual value. A page
 * is at most PAGE_MAX short lines, which keeps it small.
 */
function summarize(page: OrderPage, laterPage: boolean): string {
  if (page.orders.length === 0) {
    return laterPage
      ? "No more orders: the previous page was the last."
      : "No orders match these filters in this company. Try a wider date range or a shorter customer or product name.";
  }
  const head = page.matching !== null ? `${page.matching} order(s) match. ` : "";
  const lines = page.orders.map((o) => `- ${o.order_ref}, ${o.ordered_on}, ${o.customer}: ${o.lines} line(s), total ${o.total}`);
  const next = page.next_cursor
    ? `\nMore orders follow. For the next page, call list_orders again with the same filters and cursor: "${page.next_cursor}"`
    : "\nThis is the last page.";
  return `${head}This page has ${page.orders.length}, newest first:\n${lines.join("\n")}${next}`;
}
