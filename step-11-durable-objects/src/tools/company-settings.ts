import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CompanySettings, getCompanySettings, updateCompanySettings } from "../company/settings";
import { getTenant } from "../tenant";
import { adminOnly, databaseFailure, toolError, unknownFieldError } from "./errors";
import { checkWriteLimit } from "./write-limit";

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

function summarize(s: CompanySettings): string {
  return (
    `currency ${s.currency}, fiscal year starts in ${MONTHS[s.fiscal_year_start_month - 1]} ` +
    `(fiscal_year_start_month ${s.fiscal_year_start_month}), ` +
    `large-sale threshold ${s.sales_threshold} ${s.currency}`
  );
}

export function registerGetCompanySettings(server: McpServer): void {
  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Read the user's company settings: the currency it reports in, the month its fiscal year starts, " +
        "and the order total it counts as a large sale. " +
        "Use this to learn which currency the company's money figures are in and when its fiscal year starts, " +
        "or when the user asks what their settings are. Any member can read them; only admins can change them (update_company_settings).",
      inputSchema: z.strictObject({}, { error: unknownFieldError("get_company_settings", "no arguments") }),
      outputSchema: CompanySettings,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const tenant = getTenant();
      let settings: CompanySettings;
      try {
        ({ settings } = await getCompanySettings(tenant));
      } catch (error) {
        return databaseFailure("read the company settings", error);
      }
      const note = settings.is_default ? " (the defaults: no admin has saved settings yet)" : "";
      return {
        content: [{ type: "text", text: `Company settings: ${summarize(settings)}${note}.` }],
        structuredContent: settings,
      };
    },
  );
}

export function registerUpdateCompanySettings(server: McpServer): void {
  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Admins only. Change the user's company settings: currency, fiscal_year_start_month and/or sales_threshold. " +
        "Pass only the fields to change; the others keep their current value. " +
        "Use this when an admin asks to change the reporting currency, the fiscal year, or what counts as a large sale. " +
        "It changes only the label and threshold the company uses: it never converts existing amounts. " +
        "If the user is not an admin, this returns a 403 error: tell them to ask a company admin.",
      inputSchema: z.strictObject(
        {
          currency: z
            .string({ error: "currency must be a three-letter ISO 4217 code, such as USD, EUR or PKR." })
            .trim()
            .toUpperCase()
            .regex(/^[A-Z]{3}$/, "currency must be a three-letter ISO 4217 code, such as USD, EUR or PKR.")
            .optional()
            .describe("Three-letter ISO 4217 currency code, e.g. USD, EUR, PKR."),
          fiscal_year_start_month: z
            .number({ error: "fiscal_year_start_month must be a whole number from 1 (January) to 12 (December)." })
            .int("fiscal_year_start_month must be a whole number from 1 (January) to 12 (December).")
            .min(1, "fiscal_year_start_month must be from 1 (January) to 12 (December).")
            .max(12, "fiscal_year_start_month must be from 1 (January) to 12 (December).")
            .optional()
            .describe("The month the fiscal year starts: 1 = January ... 12 = December."),
          sales_threshold: z
            .number({ error: "sales_threshold must be a number of 0 or more, such as 1000 or 2500.50." })
            .min(0, "sales_threshold must be 0 or more.")
            .max(9_999_999_999.99, "sales_threshold can be at most 9999999999.99.")
            .multipleOf(0.01, "sales_threshold can have at most two decimal places.")
            .optional()
            .describe("The order total, in the company's currency, that counts as a large sale. 0 or more, up to two decimals."),
        },
        { error: unknownFieldError("update_company_settings", "currency, fiscal_year_start_month and sales_threshold") },
      ),
      outputSchema: CompanySettings,
      // It overwrites the current values (not additive), so destructive in
      // MCP's sense; the same call twice leaves the same settings, so idempotent.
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
      if (tenant.role !== "admin") return adminOnly("change the company settings");

      if (change.currency === undefined && change.fiscal_year_start_month === undefined && change.sales_threshold === undefined) {
        return toolError(
          "Nothing to change: pass at least one of currency, fiscal_year_start_month or sales_threshold. " +
            "Call get_company_settings to see the current values.",
        );
      }

      let result: Awaited<ReturnType<typeof updateCompanySettings>>;
      try {
        result = await updateCompanySettings(tenant, change);
      } catch (error) {
        return databaseFailure("save the company settings", error);
      }
      const lag = result.cacheCleared
        ? ""
        : ` Other sessions may see the old settings for up to 5 minutes.`;
      return {
        content: [{ type: "text", text: `Saved. Company settings are now: ${summarize(result.settings)}.${lag}` }],
        structuredContent: result.settings,
      };
    },
  );
}
