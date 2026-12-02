import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { deleteNote, NoteId } from "../notes/store";

export function registerDeleteNote(server: McpServer, kv: KVNamespace): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one account note by its ID. It cannot be undone. " +
        "Use this only when the user asks to delete or remove a specific note. " +
        "If you don't have the ID, call list_notes first.",
      inputSchema: z.object({ id: NoteId }),
      outputSchema: z.object({
        id: z.uuid().describe("The ID of the deleted note."),
        title: z.string().describe("The title the deleted note had."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true, // removes data for good
        idempotentHint: true, // deleting again changes nothing more
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const deleted = await deleteNote(kv, id);
      if (!deleted) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `No note with ID ${id}, so nothing was deleted. Call list_notes to see the notes that exist and their IDs.`,
            },
          ],
        };
      }
      return {
        content: [{ type: "text", text: `Deleted note "${deleted.title}" (ID ${deleted.id}).` }],
        structuredContent: { id: deleted.id, title: deleted.title },
      };
    },
  );
}
