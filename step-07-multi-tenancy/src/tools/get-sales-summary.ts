import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenant } from "../tenant";
import { forTenant } from "../db/client";
import { GROUP_BY, SalesSummary, salesSummary } from "../sales/summary";
import { databaseFailure, unknownFieldError } from "./errors";
import { checkRange, dateField } from "./fields";

export function registerGetSalesSummary(server: McpServer): void {
  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Total the user's company's sales over a date range, grouped by month, product or customer: orders, units and " +
        "revenue per group, plus the grand totals for the whole range. " +
        "Use this when the user asks how much was sold, by whom or of what, over any period (for example 'sales by " +
        "month this quarter' or 'top customers since June'), instead of paging through list_orders and adding up. " +
        "group_by is month, product or customer. from and to are dates (inclusive); omit them for all time. " +
        "limit caps the rows, 1 to 24, default 12: for month it keeps the latest months in the range, for product and " +
        "customer the highest revenue. groups says how many there are in all, so say so if the user sees only the top few. " +
        "Each product or customer row has its id, for other tools. Money is exact decimal text. " +
        "For fixed questions such as price changes or products never sold, use answer_business_question.",
      inputSchema: z.strictObject(
        {
          group_by: z
            .enum(GROUP_BY, { error: `group_by must be one of: ${GROUP_BY.join(", ")}.` })
            .describe("How to group the totals: month, product or customer."),
          from: dateField("from", "First day to include, YYYY-MM-DD. Omit to start from the first sale."),
          to: dateField("to", "Last day to include, YYYY-MM-DD. Omit to run to the latest sale."),
          limit: z
            .number({ error: "limit must be a whole number from 1 to 24, or omitted for 12." })
            .int("limit must be a whole number from 1 to 24.")
            .min(1, "limit must be at least 1.")
            .max(24, "limit can be at most 24. Narrow the date range to see other groups.")
            .default(12)
            .describe("Most rows to return, 1 to 24. Defaults to 12."),
        },
        { error: unknownFieldError("get_sales_summary", "group_by, from, to and limit") },
      ),
      outputSchema: SalesSummary,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ group_by, from, to, limit }) => {
      const rangeError = checkRange(from, to);
      if (rangeError) return rangeError;

      // The company comes from the verified token, never from the model.
      const tenant = getTenant();
      const { orgId } = tenant;
      let summary: SalesSummary;
      try {
        summary = await forTenant(
          tenant,
          (client) => salesSummary(client, orgId, group_by, { from: from ?? null, to: to ?? null }, limit),
          { readOnly: true },
        );
      } catch (error) {
        return databaseFailure(`summarize sales by ${group_by}`, error);
      }

      return { content: [{ type: "text", text: summarize(summary) }], structuredContent: summary };
    },
  );
}

/**
 * The text a model reads. Some clients (Claude chat, for one) show the model
 * only this text, not structuredContent, so each product or customer carries
 * its id here too: create_order needs it, and a name alone can't be passed.
 */
function summarize(s: SalesSummary): string {
  const period = s.from || s.to ? `from ${s.from ?? "the first sale"} to ${s.to ?? "the latest sale"}` : "for all time";
  if (s.totals.orders === 0) {
    return `No sales ${period} in this company. If the user expected some, try a wider date range.`;
  }
  const head = `Sales ${period}: ${s.totals.orders} order(s), ${s.totals.units} unit(s), revenue ${s.totals.revenue}.`;
  const idName = s.group_by === "month" ? null : `${s.group_by}_id`; // product_id or customer_id, as create_order calls them
  const rows = s.rows.map(
    (r) =>
      `- ${r.label}${idName && r.id !== null ? ` (${idName} ${r.id})` : ""}: ` +
      `revenue ${r.revenue}, ${r.orders} order(s), ${r.units} unit(s)`,
  );
  const which =
    s.groups > s.rows.length
      ? s.group_by === "month"
        ? `The latest ${s.rows.length} of ${s.groups} months:`
        : `The top ${s.rows.length} of ${s.groups} ${s.group_by}s by revenue:`
      : `By ${s.group_by}:`;
  return `${head}\n${which}\n${rows.join("\n")}`;
}
