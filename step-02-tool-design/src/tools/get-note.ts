import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getNote, Note, NoteId } from "../notes/store";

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
      const note = await getNote(kv, id);
      if (!note) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `No note with ID ${id}. Call list_notes to see the notes that exist and their IDs.`,
            },
          ],
        };
      }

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
