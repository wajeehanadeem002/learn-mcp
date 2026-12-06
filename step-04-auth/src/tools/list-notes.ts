import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getIdentity } from "../auth/identity";
import { listNotes, NoteSummary } from "../notes/store";
import { storageFailure, toolError } from "./errors";

export function registerListNotes(server: McpServer, kv: KVNamespace): void {
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List saved account notes: ID, title, category, customer and creation time, without the note text. " +
        "Use this when the user asks what notes exist, or to find a note's ID before get_note or delete_note. " +
        "Returns up to `limit` notes per page; pass the returned nextCursor to get the next page. " +
        "Does not return the full note text: use get_note for that. A note created in the last minute may not appear yet.",
      inputSchema: z.object({
        limit: z
          .number({ error: "limit must be a whole number from 1 to 50, or omitted for 20." })
          .int("limit must be a whole number from 1 to 50.")
          .min(1, "limit must be at least 1.")
          .max(50, "limit can be at most 50. Use nextCursor to get more notes page by page.")
          .default(20)
          .describe("How many notes to return in this page, 1 to 50. Defaults to 20."),
        cursor: z
          .string()
          .min(1)
          .max(1024)
          .optional()
          .describe("The nextCursor from a previous list_notes call, to get the next page. Omit for the first page."),
      }),
      outputSchema: z.object({
        notes: z.array(NoteSummary),
        nextCursor: z
          .string()
          .nullable()
          .describe("Pass this as cursor to get the next page, or null if there are no more notes."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit, cursor }) => {
      let result: Awaited<ReturnType<typeof listNotes>>;
      try {
        // The owner comes from the verified token, so this lists only the caller's notes.
        result = await listNotes(kv, getIdentity(), { limit, cursor });
      } catch (error) {
        // KV rejects a cursor it didn't issue (or one that has expired). That
        // is the model's to fix, so say how, rather than blaming storage.
        if (cursor) {
          console.error("list_notes failed with a cursor", error);
          return toolError(
            "That cursor is not valid or has expired. Call list_notes without a cursor to start again from the first page.",
          );
        }
        return storageFailure("list the notes", error, "nothing");
      }

      let text: string;
      if (result.notes.length === 0) {
        // An empty page after a cursor is either the end of the list or a
        // cursor from somewhere else; tell the model both, so it can recover.
        text = cursor
          ? "No more notes after this cursor. If you expected more, call list_notes without a cursor to start from the first page."
          : "No notes yet. Use create_note to save one.";
      } else {
        const lines = result.notes.map(
          (n) => `- ${n.title} (${n.category}${n.customer ? `, ${n.customer}` : ""}) id ${n.id}`,
        );
        const more = result.nextCursor ? "\nMore notes exist: call list_notes again with the nextCursor." : "";
        text = `${result.notes.length} note(s):\n${lines.join("\n")}${more}`;
      }

      return {
        content: [{ type: "text", text }],
        structuredContent: result,
      };
    },
  );
}
