import { type McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { getIdentity } from "../auth/identity";
import { getNote, listNotes, type Note, NoteId } from "../notes/store";

/**
 * Each note as a resource at note://{id}.
 *
 * A resource is read, not called: the host app (or the user, through a picker)
 * decides which notes to attach to the chat. The model never chooses here, which
 * is the difference from get_note, the tool that reads the same data.
 */

/** How many notes resources/list returns. The SDK doesn't page resources/list. */
export const RESOURCE_LIST_MAX = 100;

const uriFor = (id: string) => `note://${id}`;

/** The note as markdown. The body is labelled, so it reads as user data, not instructions. */
function toMarkdown(note: Note): string {
  const about = note.customer ? ` · customer: ${note.customer}` : "";
  return [
    `# ${note.title}`,
    "",
    `Category: ${note.category}${about} · created ${note.createdAt}`,
    "",
    "## Note text",
    "",
    note.body,
  ].join("\n");
}

export function registerNoteResources(server: McpServer, kv: KVNamespace): void {
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      // resources/list: the notes a client can offer in its picker.
      list: async () => {
        try {
          // Only the caller's notes, as with list_notes.
          const { notes } = await listNotes(kv, getIdentity(), { limit: RESOURCE_LIST_MAX });
          return {
            resources: notes.map((n) => ({
              uri: uriFor(n.id),
              name: n.id,
              title: n.title,
              description: [n.category, n.customer, n.createdAt.slice(0, 10)].filter(Boolean).join(", "),
              mimeType: "text/markdown",
            })),
          };
        } catch (error) {
          // The host, not the model, reads resources, so a protocol error is
          // the right signal here. Log the real cause for us.
          console.error("resources/list failed to list notes", error);
          throw error;
        }
      },
    }),
    {
      title: "Account note",
      description:
        `One saved account note, as markdown: title, category, customer, date and the note text. ` +
        `The list shows up to ${RESOURCE_LIST_MAX} notes; use the list_notes tool to page through more.`,
      mimeType: "text/markdown",
    },
    // resources/read: one note's full text.
    async (uri, variables) => {
      const parsed = NoteId.safeParse(variables.id);
      // A malformed ID can't name a note, so it is simply "not found".
      if (!parsed.success) throw new ResourceNotFoundError(uri.href);

      let note: Note | null;
      try {
        note = await getNote(kv, getIdentity(), parsed.data);
      } catch (error) {
        console.error("resources/read failed to read a note", error);
        throw error;
      }
      // The spec forbids empty contents for a missing resource: return an error.
      if (!note) throw new ResourceNotFoundError(uri.href);

      return {
        contents: [{ uri: uri.href, mimeType: "text/markdown", text: toMarkdown(note) }],
      };
    },
  );
}
