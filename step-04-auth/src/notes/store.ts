import { z } from "zod";

/**
 * The notes store: one Zod schema per shape, and the only code that touches
 * the NOTES KV namespace. Tools call these helpers and never build KV keys
 * themselves, so how keys look is decided in one place.
 *
 * Every key starts with the owner's company and user:
 *   org:<orgId>:user:<userId>:note:<noteId>
 * The owner always comes from the verified identity (getIdentity()), never
 * from a tool argument, so a user can't even name another user's key.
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

/** Whose notes these are. Built only from getIdentity(), never from tool input. */
export type NoteOwner = { orgId: string; userId: string };

// The one place a KV key is built. Listing uses the prefix, so a list only
// ever sees this owner's notes.
const ownerPrefix = (owner: NoteOwner) => `org:${owner.orgId}:user:${owner.userId}:note:`;
const keyFor = (owner: NoteOwner, id: string) => `${ownerPrefix(owner)}${id}`;

export type NewNote = Pick<Note, "title" | "body" | "category" | "customer">;

/** Saves a new note for this owner and returns it with its generated ID. */
export async function createNote(kv: KVNamespace, owner: NoteOwner, input: NewNote): Promise<Note> {
  const note: Note = {
    id: crypto.randomUUID(),
    ...input,
    createdAt: new Date().toISOString(),
  };
  // Zod drops keys a schema doesn't name, so this is the note without its body.
  const summary = NoteSummary.parse(note);
  await kv.put(keyFor(owner, note.id), JSON.stringify(note), { metadata: summary });
  return note;
}

/**
 * Reads one of this owner's notes, or null if they have no note with this ID
 * (another user's note is "not found" too, so its existence isn't revealed).
 * Throws if KV fails or the stored value isn't a valid note.
 */
export async function getNote(kv: KVNamespace, owner: NoteOwner, id: string): Promise<Note | null> {
  const raw = await kv.get(keyFor(owner, id), "json");
  if (raw === null) return null;
  // Parse what comes back: KV holds whatever was written, so don't trust its shape.
  return Note.parse(raw);
}

/** Lists one page of this owner's note summaries, plus the cursor for the next page. */
export async function listNotes(
  kv: KVNamespace,
  owner: NoteOwner,
  options: { limit: number; cursor?: string },
): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
  const page = await kv.list({ prefix: ownerPrefix(owner), limit: options.limit, cursor: options.cursor });
  const notes = page.keys.flatMap((key) => {
    const parsed = NoteSummary.safeParse(key.metadata);
    return parsed.success ? [parsed.data] : [];
  });
  return { notes, nextCursor: page.list_complete ? null : page.cursor };
}

/** Deletes one of this owner's notes. Returns the deleted note, or null if they have none with this ID. */
export async function deleteNote(kv: KVNamespace, owner: NoteOwner, id: string): Promise<Note | null> {
  const existing = await getNote(kv, owner, id);
  if (!existing) return null;
  await kv.delete(keyFor(owner, id));
  return existing;
}
