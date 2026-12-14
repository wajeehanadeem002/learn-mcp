import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CompanyPlaybook, PLAYBOOK_LIMITS, updateCompanyPlaybook } from "../company/playbook";
import { getTenant } from "../tenant";
import { adminOnly, databaseFailure, toolError, unknownFieldError } from "./errors";
import { checkWriteLimit } from "./write-limit";

/**
 * update_company_playbook: an admin writes the data behind their company's
 * company-playbook skill. It stores plain data only; src/skills/playbook.ts
 * renders it, quoted, into the skill.
 *
 * The limits keep the skill small enough for any model's context and keep out
 * control characters (which could hide text from a person reviewing the
 * skill). They are not a filter for "bad" words: whatever an admin writes
 * stays quoted data, so it can't become an instruction however it is phrased.
 */

/** Printable text: no control characters except, where allowed, line breaks and tabs. */
const NO_CONTROL = /^[^\u0000-\u0008\u000B-\u001F\u007F]*$/;
const SINGLE_LINE = /^[^\u0000-\u001F\u007F]*$/;

function summarize(p: CompanyPlaybook): string {
  const target = p.monthly_sales_target ?? "not set";
  const steps = p.sign_off_steps.length === 0 ? "none" : p.sign_off_steps.map((s, i) => `${i + 1}. ${s}`).join("; ");
  const terms = p.product_terms === "" ? "not set" : `${p.product_terms.length} characters`;
  return `monthly sales target ${target}, product terms ${terms}, sign-off steps: ${steps}`;
}

export function registerUpdateCompanyPlaybook(server: McpServer): void {
  server.registerTool(
    "update_company_playbook",
    {
      title: "Update company playbook",
      description:
        "Admins only. Change the user's company playbook: monthly_sales_target, product_terms and/or sign_off_steps. " +
        "Pass only the fields to change; the others keep their current value. " +
        "Use this when an admin asks to set or change the company's monthly sales target, its product terms, or who " +
        "signs off a monthly sales review. The playbook is served to the company's own users as the company-playbook " +
        "skill, as quoted company data; after a change, their AI app may ask them to approve the skill again. " +
        "monthly_sales_target is in the company's currency (get_company_settings). " +
        "If the user is not an admin, this returns a 403 error: tell them to ask a company admin.",
      inputSchema: z.strictObject(
        {
          monthly_sales_target: z
            .number({ error: "monthly_sales_target must be a number of 0 or more, such as 50000 or 12500.50." })
            .min(0, "monthly_sales_target must be 0 or more.")
            .max(PLAYBOOK_LIMITS.maxTarget, `monthly_sales_target can be at most ${PLAYBOOK_LIMITS.maxTarget}.`)
            .multipleOf(0.01, "monthly_sales_target can have at most two decimal places.")
            .optional()
            .describe("The revenue the company aims for each month, in its currency, 0 or more, up to two decimals."),
          product_terms: z
            .string({ error: "product_terms must be text." })
            .trim()
            .max(PLAYBOOK_LIMITS.productTermsChars, `product_terms can be at most ${PLAYBOOK_LIMITS.productTermsChars} characters.`)
            .regex(NO_CONTROL, "product_terms can't contain control characters (line breaks and tabs are fine).")
            .optional()
            .describe(`The company's product and pricing terms, plain text, at most ${PLAYBOOK_LIMITS.productTermsChars} characters. "" clears them.`),
          sign_off_steps: z
            .array(
              z
                .string({ error: "each sign-off step must be text." })
                .trim()
                .min(1, "a sign-off step can't be empty.")
                .max(PLAYBOOK_LIMITS.signOffStepChars, `each sign-off step can be at most ${PLAYBOOK_LIMITS.signOffStepChars} characters.`)
                .regex(SINGLE_LINE, "each sign-off step must be one line with no control characters."),
              { error: "sign_off_steps must be a list of short steps." },
            )
            .max(PLAYBOOK_LIMITS.signOffSteps, `sign_off_steps can have at most ${PLAYBOOK_LIMITS.signOffSteps} steps.`)
            .optional()
            .describe(
              `Who signs off a monthly sales review, in order, such as "Sales lead checks the figures". ` +
                `At most ${PLAYBOOK_LIMITS.signOffSteps} steps of ${PLAYBOOK_LIMITS.signOffStepChars} characters. ` +
                "Replaces the whole list; [] clears it.",
            ),
        },
        { error: unknownFieldError("update_company_playbook", "monthly_sales_target, product_terms and sign_off_steps") },
      ),
      outputSchema: CompanyPlaybook,
      // It overwrites the current values, so destructive in MCP's sense, like
      // update_company_settings; the same call twice gives the same playbook.
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (change) => {
      const tenant = getTenant();
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;

      // The role comes from the member table for THIS request.
      if (tenant.role !== "admin") return adminOnly("change the company playbook");

      if (change.monthly_sales_target === undefined && change.product_terms === undefined && change.sign_off_steps === undefined) {
        return toolError("Nothing to change: pass at least one of monthly_sales_target, product_terms or sign_off_steps.");
      }

      let result: Awaited<ReturnType<typeof updateCompanyPlaybook>>;
      try {
        result = await updateCompanyPlaybook(tenant, change);
      } catch (error) {
        return databaseFailure("save the company playbook", error);
      }
      const lag = result.cacheCleared ? "" : " Other sessions may see the old playbook for up to 5 minutes.";
      return {
        content: [
          {
            type: "text",
            text:
              `Saved. The company playbook is now: ${summarize(result.playbook)}.${lag} ` +
              "The company-playbook skill shows the new values; the user's AI app may ask them to approve it again.",
          },
        ],
        structuredContent: result.playbook,
      };
    },
  );
}
