import { z } from "zod";

/**
 * The notes store: one Zod schema per shape, and the only code that touches
 * the NOTES KV namespace. Tools call these helpers and never build KV keys
 * themselves, so changing how keys look (step 4 adds the user, step 7 the
 * company) happens in one place.
 */

// Limits shared by the input schemas and the stored shape.
export const TITLE_MAX = 100;
export const BODY_MAX = 2000;
export const CUSTOMER_MAX = 100;

/** What kind of note this is. An enum, so the model can't invent categories. */
export const NoteCategory = z
  .enum(["call", "meeting", "follow_up", "general"], {
    error: "category must be one of: call, meeting, follow_up, general. Use general if none fits.",
  })
  .describe(
    "call: a phone or video call. meeting: an in-person visit. follow_up: something to do later. general: anything else.",
  );

/** A note ID as create_note returns it (a UUID). */
export const NoteId = z
  .uuid({
    error:
      "id must be a note ID (a UUID like '3f2b8c1e-...') as returned by create_note or list_notes. " +
      "Call list_notes to find it; don't use a title or a number.",
  })
  .describe("The note's ID, as returned by create_note or list_notes.");

/** The full note, as stored in KV and returned by get_note. */
export const Note = z.object({
  id: z.uuid(),
  title: z.string().describe("Short title of the note."),
  body: z.string().describe("The full text of the note."),
  category: NoteCategory,
  customer: z.string().nullable().describe("The customer account the note is about, or null."),
  createdAt: z.iso.datetime().describe("When the note was created, ISO 8601 (UTC)."),
});
export type Note = z.infer<typeof Note>;

/**
 * The short form list_notes returns: everything except the body. It is kept as
 * KV metadata next to each key, so listing needs one KV call per page instead
 * of one read per note.
 */
export const NoteSummary = Note.omit({ body: true });
export type NoteSummary = z.infer<typeof NoteSummary>;

const KEY_PREFIX = "note:";
const keyFor = (id: string) => `${KEY_PREFIX}${id}`;

export type NewNote = Pick<Note, "title" | "body" | "category" | "customer">;

/** Saves a new note and returns it with its generated ID. */
export async function createNote(kv: KVNamespace, input: NewNote): Promise<Note> {
  const note: Note = {
    id: crypto.randomUUID(),
    ...input,
    createdAt: new Date().toISOString(),
  };
  // Zod drops keys a schema doesn't name, so this is the note without its body.
  const summary = NoteSummary.parse(note);
  await kv.put(keyFor(note.id), JSON.stringify(note), { metadata: summary });
  return note;
}

/**
 * Reads one note, or null if there is no note with this ID. Throws if KV fails
 * or the stored value isn't a valid note, so "not found" never hides a fault.
 */
export async function getNote(kv: KVNamespace, id: string): Promise<Note | null> {
  const raw = await kv.get(keyFor(id), "json");
  if (raw === null) return null;
  // Parse what comes back: KV holds whatever was written, so don't trust its shape.
  return Note.parse(raw);
}

/** Lists one page of note summaries, plus the cursor for the next page. */
export async function listNotes(
  kv: KVNamespace,
  options: { limit: number; cursor?: string },
): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
  const page = await kv.list({ prefix: KEY_PREFIX, limit: options.limit, cursor: options.cursor });
  const notes = page.keys.flatMap((key) => {
    const parsed = NoteSummary.safeParse(key.metadata);
    return parsed.success ? [parsed.data] : [];
  });
  return { notes, nextCursor: page.list_complete ? null : page.cursor };
}

/** Deletes a note. Returns the deleted note, or null if it did not exist. */
export async function deleteNote(kv: KVNamespace, id: string): Promise<Note | null> {
  const existing = await getNote(kv, id);
  if (!existing) return null;
  await kv.delete(keyFor(id));
  return existing;
}
