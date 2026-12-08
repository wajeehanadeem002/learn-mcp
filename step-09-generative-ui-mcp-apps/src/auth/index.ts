import { env } from "cloudflare:workers";
import { createAuth } from "./create-auth";

/**
 * The Worker's one Better Auth instance, built once when the Worker starts
 * from its bindings. It holds configuration and handles to D1, never request
 * data, so sharing it between requests is safe.
 */
export const auth = createAuth({
  database: env.DB,
  secret: env.BETTER_AUTH_SECRET,
  baseURL: env.BETTER_AUTH_URL,
});
