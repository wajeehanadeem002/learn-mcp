import { errorSummary } from "../db/client";
import { userState } from "../state";
import { WRITE_LIMIT, WRITE_WINDOW_SECONDS, type WriteCallResult } from "../state/user-state";
import type { TenantContext } from "../tenant";
import { toolError, type ToolError } from "./errors";

/**
 * The first line of every write tool: counts this call against the user's
 * limit, and returns the error to send back if they are over it.
 *
 *   const limited = await checkWriteLimit(tenant);
 *   if (limited) return limited;
 *
 * It comes before the role check and any database work, so a script stuck in a
 * loop costs one small object call, not a Neon connection. Every app the user
 * connects shares the count, because it belongs to the user, not a session.
 * Arguments that break a tool's schema are refused before the tool runs, so
 * they don't count. test/rate-limit.test.ts fails if a write tool skips this.
 */
export async function checkWriteLimit(tenant: TenantContext): Promise<ToolError | null> {
  let result: WriteCallResult;
  try {
    result = await userState(tenant).takeWriteCall();
  } catch (error) {
    // Refuse rather than let writes through uncounted.
    console.error("the write limit couldn't be checked", errorSummary(error));
    return toolError(
      "Could not check this user's rate limit, so the call was refused. Nothing was changed. " +
        "Try again in a moment; if it keeps failing, tell the user the service is having trouble.",
    );
  }
  if (result.allowed) return null;
  return toolError(
    `Rate limit reached: a user can make ${WRITE_LIMIT} calls to tools that change something in any ` +
      `${WRITE_WINDOW_SECONDS} seconds. This call was refused and changed nothing. ` +
      `Wait ${result.retryAfterSeconds} seconds, then make the same call again; calling sooner will be refused too. ` +
      "Tools that only read still work. If you can't wait, tell the user what is left to do and when to ask again.",
  );
}
