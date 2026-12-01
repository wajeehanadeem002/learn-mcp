import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

/**
 * The handler is created ONCE, when the Worker starts. It holds no request
 * data: for every request it calls createServer() to build a fresh McpServer,
 * answers that one request with it, and throws it away. This is what makes the
 * server stateless, so any copy of the Worker can answer any request.
 */
const mcpHandler = createMcpHandler(createServer, {
  // Clients still on the older spec open with an `initialize` handshake.
  // Answer them too, but statelessly: no protocol session is kept.
  legacy: "stateless",
});

// Export an object with fetch, not the handler itself: Wrangler would treat a
// function default export as a WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    // The handler serves /mcp by default; routing here makes that visible.
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }
    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
