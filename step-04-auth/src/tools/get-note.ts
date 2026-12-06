import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getIdentity } from "../auth/identity";
import { getNote, Note, NoteId } from "../notes/store";
import { noteNotFound, storageFailure } from "./errors";

export function registerGetNote(server: McpServer, kv: KVNamespace): void {
  server.registerTool(
    "get_note",
    {
      title: "Read a note",
      description:
        "Read one account note in full, including its text, by its ID. " +
        "Use this when the user wants to see what a note says. If you don't have the ID, call list_notes first to find it.",
      inputSchema: z.object({ id: NoteId }),
      outputSchema: Note,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      let note: Note | null;
      try {
        // Another user's note ID is simply "not found": the key includes the caller.
        note = await getNote(kv, getIdentity(), id);
      } catch (error) {
        return storageFailure("read the note", error, "nothing");
      }
      if (!note) return noteNotFound(id);

      const about = note.customer ? ` about ${note.customer}` : "";
      return {
        content: [
          {
            type: "text",
            // The note text is user data, so it is labelled as such rather than
            // mixed into the tool's own words.
            text: `Note "${note.title}" (${note.category}${about}, created ${note.createdAt}). Note text:\n${note.body}`,
          },
        ],
        structuredContent: note,
      };
    },
  );
}
