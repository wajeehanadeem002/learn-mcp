import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";

/**
 * Builds a brand-new MCP server for ONE request.
 *
 * createMcpHandler calls this factory on every request, so nothing here is
 * shared between calls or between users. Anything that must last longer than
 * a single request belongs in a store (here the NOTES KV namespace), never in
 * a variable: another copy of the Worker may answer the next call.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-02",
    version: "1.0.0",
  });

  // The factory gets no env argument, so read the KV binding from the
  // runtime's env. It is a handle to shared storage, not data in memory.
  const notes = env.NOTES;

  // Read tools first, then the tools that change data.
  registerListNotes(server, notes);
  registerGetNote(server, notes);
  registerCreateNote(server, notes);
  registerDeleteNote(server, notes);

  return server;
}
