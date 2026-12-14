import { z } from "zod";
import { SafeId, type TenantContext } from "./context";

/**
 * Names for everything the server stores or sends outside Postgres, built
 * from the tenant context and nothing else. Row-level security protects the
 * rows; these keep KV keys, Durable Objects and background messages apart
 * (book lesson 18.12). Every later step uses them instead of writing a name
 * by hand.
 */

/** One part of a key: no ":" (it would read as a level of the key) and not empty. */
const KeyPart = z.string().regex(/^[^:]{1,128}$/, "a key part must be 1 to 128 characters with no ':'");

/**
 * A Workers KV key for this company: `org:<orgId>:<part>:<part>...`.
 *
 *   tenantKey(ctx, "settings")          -> "org:abc:settings"
 *   tenantKey(ctx, "cache", "summary")  -> "org:abc:cache:summary"
 *
 * The company always comes first and always comes from the context, so no
 * part, however it was built, can name another company's key.
 */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company, such as \"settings\".");
  const orgId = SafeId.parse(ctx.orgId);
  const checked = parts.map((part) => {
    const result = KeyPart.safeParse(part);
    if (!result.success) throw new Error(`tenantKey part ${JSON.stringify(part)}: ${result.error.issues[0]?.message}`);
    return result.data;
  });
  return ["org", orgId, ...checked].join(":");
}

/**
 * A Durable Object name (for idFromName) for this company.
 *
 *   tenantObjectName(ctx)             -> "org:<orgId>:user:<userId>"   one user's state (drafts, rate limits)
 *   tenantObjectName(ctx, "company")  -> "org:<orgId>"                 state the whole company shares
 *
 * Built from the verified company and user, never from tool input, so one
 * user can never reach another user's or another company's object.
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  scope: "user" | "company" = "user",
): string {
  const orgId = SafeId.parse(ctx.orgId);
  if (scope === "company") return `org:${orgId}`;
  return `org:${orgId}:user:${SafeId.parse(ctx.userId)}`;
}

/**
 * What every queue message, Workflow run, task and event carries, so the code
 * that handles it later knows whose work it is. The handler must check it
 * again before touching data: the user may have been removed or demoted since
 * the request that started the work.
 */
export const TenantEnvelope = z.object({
  orgId: SafeId,
  userId: SafeId,
  requestId: z.uuid(),
});
export type TenantEnvelope = z.infer<typeof TenantEnvelope>;

/** The envelope for work started by this request. Role and tier are left out on purpose: re-read them when the work runs. */
export function toEnvelope(ctx: TenantContext): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}
