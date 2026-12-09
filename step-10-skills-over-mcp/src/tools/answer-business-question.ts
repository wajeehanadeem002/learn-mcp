import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenant } from "../tenant";
import { forTenant } from "../db/client";
import { answerQuestion, QUESTION_NAMES, QuestionAnswer, questionMenu } from "../sales/questions";
import { databaseFailure, unknownFieldError } from "./errors";

export function registerAnswerBusinessQuestion(server: McpServer): void {
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      // Its menu overlaps the chart (top_products, best_customers,
      // monthly_revenue), so the description says when the chart wins.
      description:
        "Answer a question about the user's company's sales by running one of ten fixed, reviewed queries, as figures in text (no chart). " +
        "Use this whenever the user asks one of these questions that get_sales_summary's chart doesn't cover: average order value, " +
        "repeat customers, products never sold, largest orders, price history, or revenue by category or city. " +
        "When the user wants to see or compare revenue over time, best sellers or top customers, use get_sales_summary instead, " +
        "which shows a chart; use top_products, best_customers or monthly_revenue here only for a quick figure inside a longer answer. " +
        `Pick the question that matches: ${questionMenu()}. ` +
        "Pass year to cover one calendar year (for example 2025), or omit it for all years. " +
        "limit caps the rows for the ranked questions (top_products, best_customers, repeat_customers, largest_orders). " +
        "Money is returned as exact decimal text in the company's currency. " +
        "If no question fits, say so and suggest the closest one; this tool can't run other queries and never accepts SQL. " +
        "An empty result means the company has no matching sales, not an error.",
      inputSchema: z.strictObject(
        {
          question: z
            .enum(QUESTION_NAMES, { error: `question must be one of: ${QUESTION_NAMES.join(", ")}.` })
            .describe("Which business question to answer."),
          year: z
            .number({ error: "year must be a four-digit year such as 2025, or omitted for all years." })
            .int("year must be a whole year such as 2025.")
            .min(2000, "year must be 2000 or later.")
            .max(2100, "year must be 2100 or earlier.")
            .optional()
            .describe("Calendar year to cover, such as 2025. Omit for all years."),
          limit: z
            .number({ error: "limit must be a whole number from 1 to 20, or omitted for 10." })
            .int("limit must be a whole number from 1 to 20.")
            .min(1, "limit must be at least 1.")
            .max(20, "limit can be at most 20.")
            .default(10)
            .describe("Most rows to return for ranked questions, 1 to 20. Defaults to 10. Ignored by the others."),
        },
        { error: unknownFieldError("answer_business_question", "question, year and limit") },
      ),
      outputSchema: QuestionAnswer,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, year, limit }) => {
      // The company comes from the verified token, never from the model.
      const tenant = getTenant();
      const { orgId } = tenant;
      let answer: QuestionAnswer;
      try {
        answer = await forTenant(tenant, (client) => answerQuestion(client, orgId, question, { year: year ?? null, limit }), { readOnly: true });
      } catch (error) {
        return databaseFailure(`answer ${question}`, error);
      }

      const period = answer.year === null ? "all years" : String(answer.year);
      let text: string;
      if (answer.rows.length === 0) {
        text = `${question} for ${period}: no matching sales in this company. If the user expected data, it may not have been loaded for their company yet.`;
      } else {
        // Every row and every column, ids included: some clients show the model
        // only this text, so nothing a follow-up call needs may live only in
        // structuredContent. Ranked questions stop at 20 rows; the others are
        // one row per month, category, city or product, so this stays small.
        const lines = answer.rows.map((row) => "- " + answer.columns.map((c) => `${c}: ${row[c] ?? "none"}`).join(", "));
        text = `${question} for ${period}, ${answer.rows.length} row(s):\n${lines.join("\n")}`;
      }
      return { content: [{ type: "text", text }], structuredContent: answer };
    },
  );
}
