/**
 * Tool errors the model can act on.
 *
 * A tool never throws to report a problem. It returns a normal result with
 * isError: true and a message that says what went wrong and what to do next,
 * because the model reads that text and decides its next call from it. A thrown
 * exception reaches the model, if at all, as an opaque failure it can't fix.
 *
 * Bad arguments (wrong type, too long, unknown category) never reach these
 * helpers: the SDK checks them against each tool's Zod schema first and returns
 * the schema's own error messages, so those messages are written for the model too.
 */

export type ToolError = {
  isError: true;
  content: { type: "text"; text: string }[];
};

/** A recoverable error: say what happened and the next step, in plain words. */
export function toolError(text: string): ToolError {
  return { isError: true, content: [{ type: "text", text }] };
}

/** The usual next step when an ID doesn't match a note. */
export function noteNotFound(id: string, consequence = ""): ToolError {
  return toolError(
    `No note with ID ${id}${consequence}. It may have been deleted, or the ID may be mistyped. ` +
      "Call list_notes to see the notes that exist and their IDs.",
  );
}

/**
 * KV itself failed (a network blip, a rate limit, unreadable data). Log the real
 * error for us, where `wrangler tail` and the dashboard show it, and tell the
 * model only what it can use: whether anything changed and whether to retry.
 * Internal details stay out of the reply.
 */
export function storageFailure(action: string, error: unknown, changed: "nothing" | "unknown"): ToolError {
  console.error(`notes storage failed while trying to ${action}`, error);
  const outcome =
    changed === "nothing"
      ? "Nothing was changed."
      : "It is not certain whether the change was saved, so call list_notes to check before trying again.";
  return toolError(
    `Could not ${action} because note storage is temporarily unavailable. ${outcome} ` +
      "Try again in a moment; if it keeps failing, tell the user the notes service is having trouble.",
  );
}
