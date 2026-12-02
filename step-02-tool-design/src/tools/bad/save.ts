import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * ⚠️ A DELIBERATELY BAD TOOL, for comparison with create_note only.
 *
 * It does the same job as create_note (save a note to KV), but every design
 * choice is the wrong one. It is NOT registered in src/server.ts, so it never
 * ships. See ../../../tool-comparison.md for what each flaw costs.
 *
 * To watch a model struggle with it, register it temporarily in createServer()
 * next to the good tools, try it in Claude, then remove it again.
 */
export function registerBadSave(server: McpServer, kv: KVNamespace): void {
  server.registerTool(
    // Flaw 1: a vague name. Save what? A note, a file, a setting, a draft?
    "save",
    {
      // Flaw 2: no title, no description. The model has only the name "save"
      // and the parameter names to guess from.

      // Flaw 3: a loose schema. One free-text "data" field the model must
      // stuff a JSON string into, and a "type" that accepts any string.
      // Nothing is required to be non-empty and nothing has a length limit.
      inputSchema: z.object({
        data: z.string(),
        type: z.string().optional(),
      }),

      // Flaw 4: no outputSchema and no annotations. Clients can't tell it
      // writes data, so they must assume the worst about it.
    },
    async ({ data, type }) => {
      // Flaw 5: it throws on bad input. JSON.parse raises a SyntaxError the
      // model sees, at best, as an opaque failure with no next step.
      const parsed: unknown = JSON.parse(data);

      // Flaw 6: it stores whatever arrived, unchecked, so a bad call becomes
      // bad data that breaks get_note and list_notes later.
      const id = crypto.randomUUID();
      await kv.put(`note:${id}`, JSON.stringify({ parsed, type }));

      // Flaw 7: a bare "ok". No ID, so the model can't read or delete what it
      // just made, and no structured content for clients.
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
