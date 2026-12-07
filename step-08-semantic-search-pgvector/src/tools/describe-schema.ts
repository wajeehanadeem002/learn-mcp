import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenant } from "../tenant";
import { forTenant } from "../db/client";
import { describeSalesSchema, TableDescription } from "../sales/schema";
import { databaseFailure, unknownFieldError } from "./errors";

export function registerDescribeSchema(server: McpServer): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe how the user's sales data is organized: the five tables (categories, customers, products, orders, order_items), " +
        "their columns, primary keys, foreign keys, UNIQUE and CHECK rules, and how many rows the user's company has in each. " +
        "Use this when the user asks how the data is structured, what a table or key is for, or why the design is normalized, " +
        "or before explaining an answer from answer_business_question. " +
        "Every key starts with org_id, the company, so no row can point at another company's row. " +
        "order_items.unit_price is the price at the time of sale, kept on purpose; products.list_price is today's price. " +
        "Returns no data rows: use answer_business_question for figures.",
      inputSchema: z.strictObject({}, { error: unknownFieldError("describe_schema", "no arguments") }),
      outputSchema: z.object({ tables: z.array(TableDescription) }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      // The company comes from the verified token, never from the model.
      const tenant = getTenant();
      const { orgId } = tenant;
      let tables: TableDescription[];
      try {
        tables = await forTenant(tenant, (client) => describeSalesSchema(client, orgId), { readOnly: true });
      } catch (error) {
        return databaseFailure("describe the sales database", error);
      }

      const lines = tables.map(
        (t) =>
          `- ${t.name} (${t.rowsInYourCompany} rows): ${t.columns.map((c) => c.name).join(", ")}; ${t.primaryKey}` +
          (t.foreignKeys.length ? `; ${t.foreignKeys.join("; ")}` : ""),
      );
      return {
        content: [{ type: "text", text: `The sales data has ${tables.length} tables:\n${lines.join("\n")}` }],
        structuredContent: { tables },
      };
    },
  );
}
