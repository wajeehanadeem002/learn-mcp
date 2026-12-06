import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getIdentity } from "../auth/identity";
import { BODY_MAX, createNote, CUSTOMER_MAX, Note, NoteCategory, TITLE_MAX } from "../notes/store";
import { storageFailure } from "./errors";

/**
 * A required, trimmed text field whose every error message names the field,
 * the rule and the fix, because the SDK returns these messages to the model.
 */
function text(field: string, max: number, hint: string) {
  return z
    .string({ error: `${field} is required and must be text. ${hint}` })
    .trim()
    .min(1, `${field} must not be empty. ${hint}`)
    .max(max, `${field} must be at most ${max} characters. Shorten it and try again.`);
}

export function registerCreateNote(server: McpServer, kv: KVNamespace, onNotesChanged: () => void): void {
  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Save a new account note, for example after a call or visit with a customer. " +
        "Use this when the user asks to note, record, log or remember something. " +
        "Each call creates a separate note and returns its ID; it never changes an existing note.",
      inputSchema: z.object({
        title: text("title", TITLE_MAX, "Give a short title, e.g. 'Price list for Karachi Foods'.").describe(
          `A short title, at most ${TITLE_MAX} characters, e.g. 'Price list for Karachi Foods'.`,
        ),
        body: text("body", BODY_MAX, "Put the note itself here.").describe(
          `The note text, at most ${BODY_MAX} characters.`,
        ),
        category: NoteCategory.default("general"),
        customer: text("customer", CUSTOMER_MAX, "Omit customer if the note isn't about one customer.")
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
      let note: Note;
      try {
        // Saved under the caller's company and user, from the verified token.
        note = await createNote(kv, getIdentity(), { title, body, category, customer: customer ?? null });
      } catch (error) {
        // The write may have landed before the error, and retrying blindly
        // would create a duplicate, so the message says to check first.
        return storageFailure("save the note", error, "unknown");
      }
      // Only after a successful save: there is a new note:// resource.
      onNotesChanged();
      return {
        // Return the ID: the model needs it to read or delete this note later.
        content: [{ type: "text", text: `Created note "${note.title}" with ID ${note.id}.` }],
        structuredContent: note,
      };
    },
  );
}
