import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getIdentity } from "../auth/identity";
import { deleteNote, type Note, NoteId } from "../notes/store";
import { noteNotFound, storageFailure } from "./errors";

export function registerDeleteNote(server: McpServer, kv: KVNamespace, onNotesChanged: () => void): void {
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
      let deleted: Note | null;
      try {
        // Only the caller's own note can be found, so only it can be deleted.
        deleted = await deleteNote(kv, getIdentity(), id);
      } catch (error) {
        // The read or the delete may have failed, so we can't promise nothing changed.
        return storageFailure("delete the note", error, "unknown");
      }
      if (!deleted) return noteNotFound(id, ", so nothing was deleted");

      // Only when a note was really removed: its note:// resource is gone.
      onNotesChanged();
      return {
        content: [{ type: "text", text: `Deleted note "${deleted.title}" (ID ${deleted.id}).` }],
        structuredContent: { id: deleted.id, title: deleted.title },
      };
    },
  );
}
