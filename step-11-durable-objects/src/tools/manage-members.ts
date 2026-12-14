import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ROLES } from "../auth/create-auth";
import { acceptUrl, INVITATION_DAYS, inviteMember, removeMember } from "../auth/membership-admin";
import { errorSummary } from "../db/client";
import { getTenant } from "../tenant";
import { adminOnly, toolError, unknownFieldError } from "./errors";
import { checkWriteLimit } from "./write-limit";

const emailField = (tool: string) =>
  z
    .email({ error: `${tool} needs email: the person's sign-in email address, such as sara@example.com.` })
    .max(254, "email can be at most 254 characters.")
    .describe("The person's sign-in email address.");

function authDatabaseFailure(tool: string, action: string, error: unknown) {
  const { orgId, requestId } = getTenant();
  console.error(`${tool} failed`, { requestId, orgId, ...errorSummary(error) });
  return toolError(
    `Could not ${action} because the sign-in database is temporarily unavailable. ` +
      "Try again in a moment; calling again is safe.",
  );
}

export function registerInviteMember(server: McpServer): void {
  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Admins only. Invite a person, by email, to join the user's company as a member or admin. " +
        "Use this when an admin asks to add someone to their company. " +
        "This server sends NO email: give the admin the accept link to send to the person themselves. " +
        `The person accepts within ${INVITATION_DAYS} days by signing in on that page with exactly this email, ` +
        "and only once their email has been verified by the Stockroom operator. " +
        "Inviting the same email again returns the same invitation. " +
        "If the user is not an admin, this returns a 403 error: tell them to ask a company admin.",
      inputSchema: z.strictObject(
        {
          email: emailField("invite_member"),
          role: z
            .enum(ROLES, { error: "role must be member or admin." })
            .default("member")
            .describe("member (the default) can use the company's data; admin can also manage settings and members."),
        },
        { error: unknownFieldError("invite_member", "email and role") },
      ),
      outputSchema: z.object({
        status: z
          .enum(["invited", "already_invited", "already_member"])
          .describe("invited: a new invitation; already_invited: the pending one, refreshed; already_member: nothing to do."),
        email: z.string(),
        role: z.enum(ROLES),
        invitation_id: z.string().nullable().describe("The invitation's ID, or null if the person is already a member."),
        expires_at: z.iso.datetime().nullable().describe("When the invitation stops working (ISO 8601, UTC)."),
        accept_url: z.string().nullable().describe("The page the person must open, signed in, to accept."),
      }),
      // Adds an invitation and changes nothing that exists (a repeat returns
      // the same pending invitation), so additive and idempotent.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ email, role }) => {
      const tenant = getTenant();
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;

      if (tenant.role !== "admin") return adminOnly("invite people to the company");

      let result: Awaited<ReturnType<typeof inviteMember>>;
      try {
        result = await inviteMember(tenant, email, role);
      } catch (error) {
        return authDatabaseFailure("invite_member", "create the invitation", error);
      }

      if (result.status === "already_member") {
        return {
          content: [{ type: "text", text: `${result.email} is already a ${result.role} of this company. Nothing was changed.` }],
          structuredContent: { ...result, invitation_id: null, expires_at: null, accept_url: null },
        };
      }
      const url = acceptUrl();
      const verb = result.status === "invited" ? "Invited" : "Already invited; refreshed the invitation for";
      const text =
        `${verb} ${result.email} as ${result.role}, valid until ${result.expiresAt.slice(0, 10)}. ` +
        `This server sends no email: send them this link yourself: ${url} . ` +
        "They must sign in there with exactly that email address, and their email must first be verified by the Stockroom operator. " +
        "After accepting, they connect (or reconnect) the AI app and choose this company.";
      return {
        content: [{ type: "text", text }],
        structuredContent: {
          status: result.status,
          email: result.email,
          role: result.role,
          invitation_id: result.invitationId,
          expires_at: result.expiresAt,
          accept_url: url,
        },
      };
    },
  );
}

export function registerRemoveMember(server: McpServer): void {
  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Admins only. Remove a person, by email, from the user's company. They lose access on their very next request, " +
        "their AI app connections to this company are revoked, and any pending invitation for them is cancelled. " +
        "Their account and their other companies are not touched. " +
        "Use this only when an admin clearly asks to remove someone; confirm the email with the admin first. " +
        "An admin can't remove themselves. If the user is not an admin, this returns a 403 error: tell them to ask a company admin.",
      inputSchema: z.strictObject(
        { email: emailField("remove_member") },
        { error: unknownFieldError("remove_member", "email") },
      ),
      outputSchema: z.object({
        status: z.literal("removed"),
        email: z.string(),
        revoked_connections: z.number().int().describe("How many of their AI app connections to this company were revoked."),
      }),
      // Takes away someone's access: destructive. Removing the same person
      // twice has no further effect: idempotent.
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ email }) => {
      const tenant = getTenant();
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;

      if (tenant.role !== "admin") return adminOnly("remove people from the company");

      let result: Awaited<ReturnType<typeof removeMember>>;
      try {
        result = await removeMember(tenant, email);
      } catch (error) {
        return authDatabaseFailure("remove_member", "remove the member", error);
      }

      if (result.status === "is_caller") {
        return toolError(
          "An admin can't remove themselves with this tool. Nothing was changed. Ask another admin of the company to do it.",
        );
      }
      if (result.status === "not_a_member") {
        return toolError(
          "No member of this company has that email, so nothing was changed. " +
            "Check the address with list_company_members.",
        );
      }
      return {
        content: [
          {
            type: "text",
            text:
              `Removed ${result.email} from this company. Their next request to this company is refused, ` +
              `and ${result.revokedConnections} AI app connection(s) to it were revoked.`,
          },
        ],
        structuredContent: { status: result.status, email: result.email, revoked_connections: result.revokedConnections },
      };
    },
  );
}
