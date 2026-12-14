import { env } from "cloudflare:workers";
import { type TenantContext, tenantObjectName } from "../tenant";
import type { UserState } from "./user-state";

/**
 * The signed-in user's own UserState object in the company they connected to.
 * This is the only place that names one, and the only way a tool reaches one:
 *
 *   const draft = await userState(getTenant()).getDraft();
 *
 * The name (org:<orgId>:user:<userId>) comes from the verified token, never
 * from tool input. Whoever picks the name picks whose draft and whose limit
 * they get, and anyone's name works: the object can't tell who is asking. A
 * model can be talked into sending another user's ID, so it never sends one.
 *
 * The company is part of the name because one person can belong to several. A
 * draft made in one company must not appear in another, where its ids mean
 * different customers and products.
 */
export function userState(ctx: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<UserState> {
  return env.USER_STATE.getByName(tenantObjectName(ctx));
}
