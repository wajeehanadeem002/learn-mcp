import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { auth } from "./auth";
import { notAMemberResponse, resolveIdentity } from "./auth/identity";
import { isPagePath, renderPage } from "./auth/pages";
import { createServer } from "./server";

/**
 * The handler is created ONCE, when the Worker starts. It holds no request
 * data: for every request it calls createServer() to build a fresh McpServer,
 * answers that one request with it, and throws it away. This is what makes the
 * server stateless, so any copy of the Worker can answer any request.
 */
const mcpHandler = createMcpHandler(
  () =>
    createServer({
      // notify publishes to the handler's in-process event bus, which every
      // open subscriptions/listen stream subscribes to. The bus lives in ONE
      // Worker isolate: only a listen stream held open on the same isolate
      // hears it. Deployed, Cloudflare runs many isolates, so a note created
      // through another one isn't announced. That is fine for this step:
      // clients also re-list resources when they open their picker. A bus
      // shared across isolates needs shared state (Durable Objects, later).
      onNotesChanged: () => mcpHandler.notify.resourcesChanged(),
    }),
  {
    // Clients still on the older spec open with an `initialize` handshake.
    // Answer them too, but statelessly: no protocol session is kept.
    legacy: "stateless",
  },
);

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
      // The token is genuine. Now check the user still belongs to the
      // company in it, and read their current role.
      const identity = await resolveIdentity(claims);
      if (!identity) return notAMemberResponse();
      // Hand the identity to the MCP handler as this request's props; tools
      // read it with getIdentity(). A new object per request, so one caller's
      // identity can never reach another request. The cast is needed because
      // ExecutionContext has more members than the handler uses; it reads
      // only props (and the two methods we pass through).
      return mcpHandler(verifiedRequest, env, {
        waitUntil: (promise) => ctx.waitUntil(promise),
        passThroughOnException: () => ctx.passThroughOnException(),
        props: identity,
      } as ExecutionContext);
    },
    { resource: `${env.BETTER_AUTH_URL}/mcp` },
  );
  return protectedHandler(request);
}
