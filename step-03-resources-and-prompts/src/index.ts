import { createMcpHandler } from "agents/mcp/server";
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
    // The handler serves /mcp by default; routing here makes that visible.
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }
    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
