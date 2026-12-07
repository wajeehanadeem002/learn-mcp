import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenant } from "../tenant";
import { forTenant } from "../db/client";
import { COMPARISONS, compareDesigns, DesignComparison } from "../sales/compare";
import { databaseFailure, unknownFieldError } from "./errors";

export function registerCompareDesigns(server: McpServer): void {
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat and normalized designs",
      description:
        "Ask the same question of the company's original flat sales spreadsheet (staging.flat_sales, one row per order line " +
        "with customer and product details retyped on every row) and of the normalized tables, and report where the answers " +
        "differ and which anomalies the flat design causes. " +
        "Use this when the user asks why the data was normalized, why the old spreadsheet gave conflicting answers " +
        "(such as a customer with two cities or a product in two categories), or what normal forms fix. " +
        "comparison is one of: customer_cities (a customer's city), product_categories (a product's category), " +
        "revenue_by_category (revenue per category and the total). " +
        "For sales figures themselves, use answer_business_question, which reads only the normalized tables.",
      inputSchema: z.strictObject(
        {
          comparison: z
            .enum(COMPARISONS, { error: `comparison must be one of: ${COMPARISONS.join(", ")}.` })
            .describe("Which question to ask of both designs."),
        },
        { error: unknownFieldError("compare_designs", "comparison") },
      ),
      outputSchema: DesignComparison,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ comparison }) => {
      // The company comes from the verified token, never from the model.
      const tenant = getTenant();
      const { orgId } = tenant;
      let result: DesignComparison;
      try {
        result = await forTenant(tenant, (client) => compareDesigns(client, orgId, comparison), { readOnly: true });
      } catch (error) {
        return databaseFailure(`compare the designs (${comparison})`, error);
      }

      const findings = result.anomalies.length
        ? result.anomalies.map((a) => `- ${a}`).join("\n")
        : "- No anomalies: both designs give the same answer for this company.";
      const text =
        `${result.question}\nFlat spreadsheet: ${result.flat.rows.length} row(s). Normalized tables: ${result.normalized.rows.length} row(s).\n` +
        `Anomalies in the flat design:\n${findings}`;
      return { content: [{ type: "text", text }], structuredContent: result };
    },
  );
}
