import { z } from "zod";
import { toolError, type ToolError } from "./errors";

/**
 * Input fields more than one tool takes, written once so every tool words its
 * errors the same way. The messages are for the model: each says how to fix
 * the call.
 */

/** A calendar date, YYYY-MM-DD. */
export function dateField(name: string, meaning: string) {
  return z.iso
    .date({ error: `${name} must be a date written as YYYY-MM-DD, such as 2025-03-31.` })
    .optional()
    .describe(meaning);
}

/** Free text to search for in names: trimmed, 1 to 120 characters. */
export function searchField(name: string, meaning: string) {
  return z
    .string({ error: `${name} must be text, such as part of a name.` })
    .trim()
    .min(1, `${name} can't be empty: leave it out to match everything.`)
    .max(120, `${name} can be at most 120 characters.`)
    .optional()
    .describe(meaning);
}

/** null if the range is fine; otherwise an error that says how to fix it. */
export function checkRange(from: string | undefined, to: string | undefined): ToolError | null {
  // YYYY-MM-DD strings compare in date order.
  if (from && to && from > to) {
    return toolError(`from (${from}) is after to (${to}). Swap them, or leave one out.`);
  }
  return null;
}
