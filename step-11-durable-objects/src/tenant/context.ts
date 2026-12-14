// From agents/mcp/server, not agents/mcp: the latter also loads the deprecated
// McpAgent class, which needs the old v1 SDK this server doesn't use.
import { getMcpAuthContext } from "agents/mcp/server";
import { z } from "zod";
import { ORG_CLAIM, ROLES } from "../auth/create-auth";
import { auth } from "../auth/index";
import { DatabaseBinding, SHARED_DATABASE } from "./databases";
import { routeFor } from "./router";

/**
 * The isolation tiers in TENANCY.md: shared tables with row-level security
 * for most companies, a dedicated database for an enterprise company.
 */
export const TIERS = ["shared", "dedicated"] as const;
export type Tier = (typeof TIERS)[number];

/**
 * An ID that is safe inside a key or object name: letters, digits, _ and -.
 * Better Auth's IDs always match. Anything else (a ":" in particular) could
 * make one company's key look like part of another's, so it is refused.
 */
export const SafeId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "must be 1 to 64 letters, digits, _ or -");

/**
 * Who a request acts for, as every tool, resource and prompt handler sees it.
 *
 *   orgId      the company chosen when the user connected (the token's org claim)
 *   userId     the signed-in user (the token's `sub`)
 *   role       their role in that company RIGHT NOW, read from the member table
 *   tier       where the company's data lives (see TENANCY.md)
 *   database   the Hyperdrive binding for that data, chosen by the tenant router
 *   requestId  a new ID for this request, for logs and background work
 *
 * Membership decides WHICH company's data a call may touch; the role decides
 * WHAT the call may do there. None of these ever comes from a tool argument:
 * a model can be talked into sending any ID, so the only trusted sources are
 * the verified token and the database.
 *
 * Tools pass the whole context to forTenant and never read tier or database:
 * the same tool code serves a shared and a dedicated company.
 */
export const TenantContext = z
  .object({
    orgId: SafeId,
    userId: SafeId,
    role: z.enum(ROLES),
    tier: z.enum(TIERS),
    database: DatabaseBinding,
    requestId: z.uuid(),
  })
  .refine((ctx) => (ctx.tier === "shared") === (ctx.database === SHARED_DATABASE), {
    message: "a shared company uses the shared database, and a dedicated one its own",
  });
export type TenantContext = z.infer<typeof TenantContext>;

/** The claims we rely on, after requireMcpAuth has checked the signature, issuer, audience and expiry. */
const VerifiedClaims = z.object({
  sub: SafeId,
  [ORG_CLAIM]: SafeId,
});

/**
 * Turns a verified access token into this request's tenant context, or null
 * when the user may not act for the token's company (no longer a member, or a
 * token without a usable company).
 *
 * Runs once per request, before any handler. Membership and role are looked
 * up on EVERY request instead of being trusted from the token: a token lives
 * for up to an hour, so a role in it would let a removed or demoted user keep
 * their old rights until it expired (book lesson 18.14).
 */
export async function resolveTenant(claims: unknown): Promise<TenantContext | null> {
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

  // Only for a member: where their company's data lives. Throws
  // TenantDatabaseUnavailable if the company's database is missing.
  const route = await routeFor(orgId);

  return {
    orgId,
    userId,
    role: toRole(member.role),
    tier: route.tier,
    database: route.database,
    requestId: crypto.randomUUID(),
  };
}

/**
 * Maps Better Auth's stored role to ours. Better Auth can store several roles
 * as "admin,member", and a company created outside this server may have an
 * "owner"; both owner and admin get admin rights, anything else is a member.
 */
export function toRole(stored: string): TenantContext["role"] {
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
 * The 503 when a member's company is routed to a database this deployment
 * can't reach. Nothing runs, and nothing falls back to the shared database.
 */
export function companyDatabaseUnavailableResponse(): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message:
          "Your company's data is not available right now, so nothing was read or changed. " +
          "Try again in a moment, and tell your company admin if it keeps happening.",
      },
      id: null,
    },
    { status: 503 },
  );
}

/**
 * This request's tenant context, for use inside a tool, resource or prompt
 * handler. It is the only way a handler learns the company.
 *
 * src/index.ts resolves the context and passes it to the MCP handler as this
 * request's props, which the handler makes available here for the length of
 * that request. If it's missing, the request never passed the /mcp guard:
 * that's a bug, so fail loudly instead of guessing a company.
 */
export function getTenant(): TenantContext {
  const parsed = TenantContext.safeParse(getMcpAuthContext()?.props);
  if (!parsed.success) {
    throw new Error("No tenant context for this request. Is /mcp behind requireMcpAuth and resolveTenant?");
  }
  return parsed.data;
}
