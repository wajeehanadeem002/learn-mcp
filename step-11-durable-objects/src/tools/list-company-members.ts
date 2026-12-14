import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenant } from "../tenant";
import { CompanyMember, listCompanyMembers } from "../auth/members";
import { errorSummary } from "../db/client";
import { toolError, unknownFieldError } from "./errors";

export function registerListCompanyMembers(server: McpServer): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Admins only. List the people in the user's current company: name, email, role (admin or member) and when they joined. " +
        "Use this when an admin asks who is in their company or who has admin rights. " +
        "Returns up to `limit` people per page; pass the returned nextOffset to get the next page. " +
        "If the user is not an admin, this returns a 403 error: tell them to ask a company admin.",
      // strictObject, like every other tool: an org_id or user_id argument is
      // refused with a message, never silently ignored.
      inputSchema: z.strictObject({
        limit: z
          .number({ error: "limit must be a whole number from 1 to 100, or omitted for 50." })
          .int("limit must be a whole number from 1 to 100.")
          .min(1, "limit must be at least 1.")
          .max(100, "limit can be at most 100. Use nextOffset to get more people page by page.")
          .default(50)
          .describe("How many people to return in this page, 1 to 100. Defaults to 50."),
        offset: z
          .number({ error: "offset must be a whole number of 0 or more, as returned in nextOffset." })
          .int("offset must be a whole number.")
          .min(0, "offset must be 0 or more.")
          .max(10_000, "offset can be at most 10000.")
          .default(0)
          .describe("The nextOffset from a previous call, to get the next page. Omit for the first page."),
      }, { error: unknownFieldError("list_company_members", "limit and offset") }),
      outputSchema: z.object({
        members: z.array(CompanyMember),
        nextOffset: z
          .number()
          .int()
          .nullable()
          .describe("Pass this as offset to get the next page, or null if there are no more people."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit, offset }) => {
      // The role was read from the member table for THIS request, so a user
      // demoted a moment ago is already refused here.
      // Membership (checked before this handler ran) decides which company;
      // the role decides what this call may do there.
      const { orgId, role, requestId } = getTenant();
      if (role !== "admin") {
        return toolError(
          "403 Forbidden: only company admins can list company members, and this user is a member. " +
            "Nothing was read. Tell the user to ask an admin of their company; don't retry this tool.",
        );
      }

      let result: Awaited<ReturnType<typeof listCompanyMembers>>;
      try {
        result = await listCompanyMembers(orgId, { limit, offset });
      } catch (error) {
        // The error's code and name only: a database message can hold row values.
        console.error("list_company_members failed to read members", { requestId, orgId, ...errorSummary(error) });
        return toolError(
          "Could not read the company's members because the sign-in database is temporarily unavailable. " +
            "Nothing was changed. Try again in a moment.",
        );
      }

      const nextOffset = result.hasMore ? offset + limit : null;
      const lines = result.members.map((m) => `- ${m.name} <${m.email}>, ${m.role}, joined ${m.joinedAt.slice(0, 10)}`);
      // The value itself, not just its name: some clients show the model only this text.
      const more = nextOffset !== null ? `\nMore people exist: for the next page, call again with offset ${nextOffset}.` : "";
      const text =
        result.members.length === 0
          ? "No more members after this offset."
          : `${result.members.length} member(s):\n${lines.join("\n")}${more}`;

      return {
        content: [{ type: "text", text }],
        structuredContent: { members: result.members, nextOffset },
      };
    },
  );
}
