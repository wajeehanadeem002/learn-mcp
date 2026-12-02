import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listNotes, NoteSummary } from "../notes/store";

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
          .number()
          .int()
          .min(1)
          .max(50)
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
      const result = await listNotes(kv, { limit, cursor });

      const lines = result.notes.map(
        (n) => `- ${n.title} (${n.category}${n.customer ? `, ${n.customer}` : ""}) id ${n.id}`,
      );
      const more = result.nextCursor ? "\nMore notes exist: call list_notes again with the nextCursor." : "";
      const text =
        result.notes.length === 0
          ? "No notes found."
          : `${result.notes.length} note(s):\n${lines.join("\n")}${more}`;

      return {
        content: [{ type: "text", text }],
        structuredContent: result,
      };
    },
  );
}
