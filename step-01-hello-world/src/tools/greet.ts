import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * greet: the smallest possible tool. It only uses its input, so two requests
 * running at the same time can never see each other's names.
 */
export function registerGreet(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      // The description is a prompt for the model: say what the tool does and
      // when to use it.
      description:
        "Return a short, friendly greeting for a person by name. Use this when the user asks you to greet, welcome or say hello to someone.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1, "name must not be empty")
          .max(100, "name must be at most 100 characters")
          .describe("The name of the person to greet, for example 'Ada'."),
      }),
      outputSchema: z.object({
        greeting: z.string().describe("The greeting text."),
      }),
      annotations: {
        readOnlyHint: true, // changes nothing
        idempotentHint: true, // same input, same answer
        openWorldHint: false, // talks to no outside system
      },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom.`;
      // A short text for the model, plus structured data for clients that use it.
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );
}
