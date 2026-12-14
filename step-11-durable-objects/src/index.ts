import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { auth } from "./auth";
import { isPagePath, renderPage } from "./auth/pages";
import { createServer } from "./server";
import { errorSummary } from "./db/client";
import { type TenantContext, companyDatabaseUnavailableResponse, notAMemberResponse, resolveTenant } from "./tenant";

/**
 * The handler is created ONCE, when the Worker starts. It holds no request
 * data: for every request it calls createServer() to build a fresh McpServer,
 * answers that one request with it, and throws it away. This is what makes the
 * server stateless, so any copy of the Worker can answer any request.
 */
const mcpHandler = createMcpHandler(
  () => createServer(),
  {
    // Clients still on the older spec open with an `initialize` handshake.
    // Answer them too, but statelessly: no protocol session is kept.
    legacy: "stateless",
  },
);

// The Worker must export the Durable Object class by name, so Cloudflare can run
// it (wrangler.jsonc binds it as USER_STATE). The /mcp handler above stays
// stateless: tools call the object, as they call Neon.
export { UserState } from "./state/user-state";

// Export an object with fetch, not the handler itself: Wrangler would treat a
// function default export as a WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Discovery documents an MCP client fetches after a 401 (served by the
    // mcp() plugin): /.well-known/oauth-protected-resource names our auth
    // server, and /.well-known/oauth-authorization-server lists its endpoints.
    // Better Auth's own endpoints (authorize, token, register, jwks, sign-in,
    // organizations) live under /api/auth/*.
    if (url.pathname.startsWith("/.well-known/") || url.pathname.startsWith("/api/auth/")) {
      return auth.handler(request);
    }

    // The pages a person sees while an AI app connects.
    if (isPagePath(url.pathname)) {
      return renderPage(url.pathname);
    }

    // The MCP endpoint, behind a token.
    if (url.pathname === "/mcp") {
      return guardMcp(request, env, ctx);
    }
    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

/**
 * Every /mcp request must carry a valid access token from our auth server.
 *
 * requireMcpAuth checks the token's signature against our signing keys, its
 * issuer, its expiry, and that its audience is exactly this server's /mcp
 * (a token minted for another server is refused). With no token or a bad
 * one, it answers 401 with a WWW-Authenticate header whose resource_metadata
 * URL points at /.well-known/oauth-protected-resource: that is how Claude and
 * ChatGPT discover where to send the user to sign in.
 */
function guardMcp(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const protectedHandler = requireMcpAuth(
    auth,
    async (verifiedRequest, claims) => {
      // The token is genuine. Resolve the tenant context ONCE for this
      // request: check the user still belongs to the company in the token,
      // and read their current role. Then route them to their company's
      // database (the tenant router).
      let tenant: TenantContext | null;
      try {
        tenant = await resolveTenant(claims);
      } catch (error) {
        // The company's route couldn't be read, or names a database this
        // Worker doesn't have. Refuse the whole request: guessing the shared
        // database could send a dedicated company's queries to the wrong place.
        console.error("could not route the request to its company's database", errorSummary(error));
        return companyDatabaseUnavailableResponse();
      }
      if (!tenant) return notAMemberResponse();
      // Hand the context to the MCP handler as this request's props; tools,
      // resources and prompts read it with getTenant(). A new object per
      // request, so one caller's context can never reach another request. The
      // cast is needed because ExecutionContext has more members than the
      // handler uses; it reads only props (and the two methods we pass through).
      return mcpHandler(verifiedRequest, env, {
        waitUntil: (promise) => ctx.waitUntil(promise),
        passThroughOnException: () => ctx.passThroughOnException(),
        props: tenant,
      } as ExecutionContext);
    },
    { resource: `${env.BETTER_AUTH_URL}/mcp` },
  );
  return protectedHandler(request);
}
