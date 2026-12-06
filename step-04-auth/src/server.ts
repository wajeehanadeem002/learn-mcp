import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListNotes } from "./tools/list-notes";
import { registerNoteResources } from "./resources/notes";
import { registerSummarizeNotes } from "./prompts/summarize-notes";

export type ServerOptions = {
  /** Called after a note is created or deleted, to tell clients the resource list changed. */
  onNotesChanged: () => void;
};

/**
 * Builds a brand-new MCP server for ONE request.
 *
 * createMcpHandler calls this factory on every request, so nothing here is
 * shared between calls or between users. Anything that must last longer than
 * a single request belongs in a store (here the NOTES KV namespace), never in
 * a variable: another copy of the Worker may answer the next call.
 */
export function createServer({ onNotesChanged }: ServerOptions): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "1.0.0",
  });

  // The factory gets no env argument, so read the KV binding from the
  // runtime's env. It is a handle to shared storage, not data in memory.
  const notes = env.NOTES;

  // Tools (the model chooses): read tools first, then the tools that change data.
  registerListNotes(server, notes);
  registerGetNote(server, notes);
  registerCreateNote(server, notes, onNotesChanged);
  registerDeleteNote(server, notes, onNotesChanged);
  // Admins only: the tool checks the caller's current role itself.
  registerListCompanyMembers(server);

  // Resources (the app or user chooses): each note at note://{id}.
  registerNoteResources(server, notes);

  // Prompts (the user chooses): one ready-made request.
  registerSummarizeNotes(server);

  return server;
}
