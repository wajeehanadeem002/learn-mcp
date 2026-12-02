import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { BODY_MAX, createNote, CUSTOMER_MAX, Note, NoteCategory, TITLE_MAX } from "../notes/store";

export function registerCreateNote(server: McpServer, kv: KVNamespace): void {
  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Save a new account note, for example after a call or visit with a customer. " +
        "Use this when the user asks to note, record, log or remember something. " +
        "Each call creates a separate note and returns its ID; it never changes an existing note.",
      inputSchema: z.object({
        title: z
          .string()
          .trim()
          .min(1, "title must not be empty")
          .max(TITLE_MAX, `title must be at most ${TITLE_MAX} characters`)
          .describe(`A short title, at most ${TITLE_MAX} characters, e.g. 'Price list for Karachi Foods'.`),
        body: z
          .string()
          .trim()
          .min(1, "body must not be empty")
          .max(BODY_MAX, `body must be at most ${BODY_MAX} characters`)
          .describe(`The note text, at most ${BODY_MAX} characters.`),
        category: NoteCategory.default("general"),
        customer: z
          .string()
          .trim()
          .min(1)
          .max(CUSTOMER_MAX)
          .optional()
          .describe("The customer account the note is about, e.g. 'Karachi Foods'. Omit if it isn't about one customer."),
      }),
      outputSchema: Note,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false, // adds a note, never overwrites one
        idempotentHint: false, // calling twice creates two notes
        openWorldHint: false,
      },
    },
    async ({ title, body, category, customer }) => {
      const note = await createNote(kv, { title, body, category, customer: customer ?? null });
      return {
        // Return the ID: the model needs it to read or delete this note later.
        content: [{ type: "text", text: `Created note "${note.title}" with ID ${note.id}.` }],
        structuredContent: note,
      };
    },
  );
}
