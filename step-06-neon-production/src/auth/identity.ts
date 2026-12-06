// From agents/mcp/server, not agents/mcp: the latter also loads the deprecated
// McpAgent class, which needs the old v1 SDK this server doesn't use.
import { getMcpAuthContext } from "agents/mcp/server";
import { z } from "zod";
import { ORG_CLAIM, ROLES } from "./create-auth";
import { auth } from "./index";

/**
 * Who is calling, as every tool handler sees it.
 *
 *   userId  the signed-in user (the token's `sub`)
 *   orgId   the company they chose when they connected (the token's org claim)
 *   role    their role in that company RIGHT NOW (read from the member table)
 *
 * None of these ever comes from a tool argument: a model can be talked into
 * sending any ID, so the only trusted source is the verified token plus the
 * database.
 */
export const Identity = z.object({
  userId: z.string().min(1),
  orgId: z.string().min(1),
  role: z.enum(ROLES),
});
export type Identity = z.infer<typeof Identity>;

/** The claims we rely on, after requireMcpAuth has checked the signature, issuer, audience and expiry. */
const VerifiedClaims = z.object({
  sub: z.string().min(1),
  [ORG_CLAIM]: z.string().min(1),
});

/**
 * Turns a verified access token into an Identity, or null if the user isn't a
 * member of the token's company any more.
 *
 * The role is looked up here on EVERY request instead of being put in the
 * token. Tokens live for an hour, so a role in the token would let a removed
 * or demoted user keep their old rights until it expired.
 */
export async function resolveIdentity(claims: unknown): Promise<Identity | null> {
  const parsed = VerifiedClaims.safeParse(claims);
  if (!parsed.success) return null;
  const userId = parsed.data.sub;
  const orgId = parsed.data[ORG_CLAIM];

  const { adapter } = await auth.$context;
  const member = await adapter.findOne<{ role: string }>({
    model: "member",
    where: [
      { field: "userId", value: userId },
      { field: "organizationId", value: orgId },
    ],
  });
  if (!member) return null;

  return { userId, orgId, role: toRole(member.role) };
}

/**
 * Maps Better Auth's stored role to ours. Better Auth can store several roles
 * as "admin,member", and a company created outside this server may have an
 * "owner"; both owner and admin get admin rights, anything else is a member.
 */
export function toRole(stored: string): Identity["role"] {
  const roles = stored.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

/**
 * The 403 for a valid token whose user can't act for its company (removed
 * from it, or a token without a company). Shaped like the 401 that
 * requireMcpAuth sends: a JSON-RPC error the client can show.
 */
export function notAMemberResponse(): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message:
          "You are not a member of the company this connection was made for. " +
          "Disconnect this app and connect again to choose a company you belong to.",
      },
      id: null,
    },
    { status: 403 },
  );
}

/**
 * The caller's identity, for use inside a tool, resource or prompt handler.
 *
 * src/index.ts puts the identity on the request before the MCP handler runs,
 * and the handler makes it available here for the length of that request. If
 * it's missing, the request never passed the /mcp guard: that's a bug, so
 * fail loudly instead of guessing a user.
 */
export function getIdentity(): Identity {
  const parsed = Identity.safeParse(getMcpAuthContext()?.props);
  if (!parsed.success) {
    throw new Error("No verified identity for this request. Is /mcp behind requireMcpAuth?");
  }
  return parsed.data;
}
