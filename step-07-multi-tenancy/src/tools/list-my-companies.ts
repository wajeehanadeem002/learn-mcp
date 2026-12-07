import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listUserCompanies, MyCompany } from "../auth/members";
import { errorSummary } from "../db/client";
import { getTenant } from "../tenant";
import { toolError, unknownFieldError } from "./errors";

const HOW_TO_SWITCH =
  "This connection works with one company for as long as it lasts; no tool can change that. " +
  "To work in another company, disconnect this app in the AI app's connector settings, connect again, and choose that company when asked.";

export function registerListMyCompanies(server: McpServer): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List the companies the user belongs to, their role in each, and which one this connection works with. " +
        "Use this when the user asks which companies they are in, which company they are working in, or how to switch company. " +
        "It cannot switch company: tell the user to disconnect and reconnect this app, then choose the other company.",
      inputSchema: z.strictObject({}, { error: unknownFieldError("list_my_companies", "no arguments") }),
      outputSchema: z.object({
        companies: z.array(MyCompany),
        how_to_switch: z.string().describe("What the user must do to work in another company."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      // The user's own memberships only: the user ID is from the verified token.
      const { orgId, userId, requestId } = getTenant();
      let companies: MyCompany[];
      try {
        companies = await listUserCompanies(userId, orgId);
      } catch (error) {
        console.error("list_my_companies failed to read memberships", { requestId, orgId, ...errorSummary(error) });
        return toolError(
          "Could not read the user's companies because the sign-in database is temporarily unavailable. " +
            "Nothing was changed. Try again in a moment.",
        );
      }
      const lines = companies.map((c) => `- ${c.name} (${c.role})${c.current ? ", this connection" : ""}`);
      const text = `The user belongs to ${companies.length} company(ies):\n${lines.join("\n")}\n${HOW_TO_SWITCH}`;
      return {
        content: [{ type: "text", text }],
        structuredContent: { companies, how_to_switch: HOW_TO_SWITCH },
      };
    },
  );
}
