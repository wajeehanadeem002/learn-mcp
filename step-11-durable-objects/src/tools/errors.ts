import { errorSummary } from "../db/client";

/**
 * Tool errors the model can act on.
 *
 * A tool never throws to report a problem. It returns a normal result with
 * isError: true and a message that says what went wrong and what to do next,
 * because the model reads that text and decides its next call from it. A thrown
 * exception reaches the model, if at all, as an opaque failure it can't fix.
 *
 * Bad arguments (an unknown question, a year out of range, a field the tool
 * doesn't take) never reach these helpers: the SDK checks them against each
 * tool's Zod schema first and returns the schema's own error messages, so those
 * messages are written for the model too.
 */

export type ToolError = {
  isError: true;
  content: { type: "text"; text: string }[];
};

/** A recoverable error: say what happened and the next step, in plain words. */
export function toolError(text: string): ToolError {
  return { isError: true, content: [{ type: "text", text }] };
}

/**
 * Postgres couldn't be reached or a query failed. Log the real error for us,
 * where `wrangler tail` and the dashboard show it, and tell the model only
 * what it can use. Every tool runs in one transaction that rolls back on
 * failure, so nothing can have changed. Hostnames, SQL and driver messages stay
 * out of the reply.
 */
export function databaseFailure(action: string, error: unknown): ToolError {
  // Code and constraint only: a Postgres message can contain row values.
  console.error(`sales database failed while trying to ${action}`, errorSummary(error));
  return toolError(
    `Could not ${action} because the sales database is temporarily unavailable. Nothing was changed. ` +
      "Try again in a moment; if it keeps failing, tell the user the sales data service is having trouble.",
  );
}

/**
 * The embeddings model couldn't turn the text into a vector (Workers AI down,
 * the daily allowance used up, or a vector of the wrong length). Log only the
 * error's name, never the user's question, and tell the model to retry later.
 */
export function searchUnavailable(action: string, error: unknown): ToolError {
  console.error(`embeddings failed while trying to ${action}`, { name: error instanceof Error ? error.name : typeof error });
  return toolError(
    `Could not ${action} because search by meaning is temporarily unavailable. Nothing was changed. ` +
      "Try again in a moment; if it keeps failing, tell the user search isn't working right now. Don't answer from general knowledge instead.",
  );
}

/**
 * The company's stored embeddings came from another model than the question's.
 * Comparing vectors from two models measures nothing, so refuse, and say who
 * can fix it: whoever loads the data reruns npm run embed with today's model.
 */
export function wrongEmbeddingModel(what: string, stored: string[], model: string): ToolError {
  return toolError(
    `The ${what} were embedded with ${stored.join(", ")}, not ${model}, so they can't be compared with this question. ` +
      "Tell the user this search isn't ready yet: the builder must run npm run embed. Don't answer from general knowledge instead.",
  );
}

/**
 * The 403 for a member calling an admin-only tool. The role was read from the
 * database for THIS request, so it is the user's role right now. It says
 * nothing about the company's data, and tells the model not to retry.
 */
export function adminOnly(action: string): ToolError {
  return toolError(
    `403 Forbidden: only company admins can ${action}, and this user is a member. Nothing was read or changed. ` +
      "Tell the user to ask an admin of their company; don't retry this tool.",
  );
}

/** Zod error for a field the tool doesn't take, such as a model trying to pass SQL. */
export function unknownFieldError(tool: string, allowed: string): (issue: { code?: string }) => string | undefined {
  return (issue) =>
    issue.code === "unrecognized_keys"
      ? `${tool} only takes ${allowed}. It never accepts SQL or a company ID: the company always comes from the user's sign-in.`
      : undefined;
}
