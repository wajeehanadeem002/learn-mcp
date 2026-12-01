import { McpServer } from "@modelcontextprotocol/server";
import { registerGetTime } from "./tools/get-time";
import { registerGreet } from "./tools/greet";

/**
 * Builds a brand-new MCP server for ONE request.
 *
 * createMcpHandler calls this factory on every request, so nothing here is
 * shared between calls or between users. Anything that must last longer than
 * a single request belongs in a store (KV, D1, Neon, a Durable Object), never
 * in a variable.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "1.0.0",
  });

  // Tools are registered on this request's server only.
  registerGreet(server);
  registerGetTime(server);

  return server;
}
