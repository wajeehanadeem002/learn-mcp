import type { McpServer } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { WidgetName } from "../../widgets/names.ts";
import { WIDGET_HASH, WIDGET_HTML } from "./bundles.generated";

/**
 * The MCP Apps screens, each a ui:// resource holding one self-contained HTML
 * page built from widgets/ by `npm run build:widgets`. A tool names one in its
 * _meta.ui.resourceUri; a host that renders MCP Apps fetches the page and shows
 * it in a sandboxed iframe with the tool's result. Hosts that don't simply show
 * the tool's text, which is why every linked tool keeps a full text answer.
 *
 * Only standard MCP Apps (@modelcontextprotocol/ext-apps), nothing specific to
 * Claude or ChatGPT, so one server works in both.
 *
 * The pages are the same for every company: they hold no data. The data comes
 * with each tool result, for the caller's company only, so no list or read
 * result here depends on who asks.
 */
type Widget = { uri: string; file: WidgetName; title: string; description: string };

/**
 * The most a widget tool's whole result (text plus structuredContent) may
 * weigh, in characters. Claude truncates tool results at about 150,000 and
 * swaps in a pointer, which a widget can't read, so stay well under (the
 * build-mcp-app skill's payload budget). Every linked tool caps its own size:
 * list_orders at 50 orders, get_sales_summary at 24 rows, open_order_form at
 * 100 customers and 100 products. Their worst cases are a few tens of KB.
 */
export const PAYLOAD_BUDGET = 130_000;

/**
 * A widget's URI carries a hash of its built page. Hosts cache a widget by
 * URI, so without it a redeployed widget can keep showing the old page; with
 * it, every changed page gets a new URI, which the resource and the tool's
 * _meta.ui.resourceUri both use, because they both read it from here.
 */
const widgetUri = (file: WidgetName) => `ui://stockroom/${file}-${WIDGET_HASH[file]}.html`;

export const ORDERS_TABLE: Widget = {
  uri: widgetUri("orders-table"),
  file: "orders-table",
  title: "Orders table",
  description:
    "An interactive table of individual orders, newest first, that can load more pages. Shown by list_orders when " +
    "the user wants to see or find orders one by one.",
};

export const SALES_CHART: Widget = {
  uri: widgetUri("sales-chart"),
  file: "sales-chart",
  title: "Sales chart",
  description:
    "A bar chart of revenue by month, product or customer, with a table view and a grouping switch. Shown by " +
    "get_sales_summary when the user asks for totals, trends or rankings.",
};

export const ORDER_FORM: Widget = {
  uri: widgetUri("order-form"),
  file: "order-form",
  title: "Order form",
  description:
    "A form to pick a customer, products and quantities, and place the order with create_order. Shown by " +
    "open_order_form when the user wants to place a new order.",
};

export const WIDGETS = [ORDERS_TABLE, SALES_CHART, ORDER_FORM] as const;

export function registerWidgetResources(server: McpServer): void {
  for (const widget of WIDGETS) {
    registerAppResource(server, widget.title, widget.uri, { description: widget.description }, async () => ({
      contents: [
        {
          uri: widget.uri,
          mimeType: RESOURCE_MIME_TYPE, // text/html;profile=mcp-app: render it, don't show the source
          text: WIDGET_HTML[widget.file],
          // No outside origins at all: the page carries its code and talks
          // only to the host. An empty CSP keeps the host's block-all default.
          _meta: { ui: { csp: {} } },
        },
      ],
    }));
  }
}
