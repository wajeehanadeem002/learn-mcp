import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const DEFAULT_TIMEZONE = "UTC";

/** Returns true if the runtime knows this IANA time zone name. */
function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * get_time: a second tool, so you can watch the model choose between tools.
 * The clock is read on every call; nothing is cached between requests.
 */
export function registerGetTime(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Return the current date and time, optionally in a given IANA time zone such as 'Asia/Karachi' or 'America/New_York'. Use this when the user asks what time or date it is somewhere. Defaults to UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(64)
          // Cheap shape check here; the real check against the time zone
          // database happens in the handler so the error can be helpful.
          .regex(/^[A-Za-z0-9_+\-/]+$/, "timezone must be an IANA name like 'Europe/London'")
          .optional()
          .describe("IANA time zone name, for example 'Asia/Karachi'. Omit for UTC."),
      }),
      outputSchema: z.object({
        timezone: z.string().describe("The time zone used."),
        localTime: z.string().describe("The current time in that zone, written for people."),
        utcOffset: z.string().describe("The zone's offset from UTC, for example 'GMT+05:00'."),
        iso: z.string().describe("The current instant in ISO 8601 (UTC)."),
      }),
      annotations: {
        readOnlyHint: true,
        // Idempotent means calling again has no extra effect on the world,
        // not that the answer stays the same. Reading the clock changes nothing.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const zone = timezone ?? DEFAULT_TIMEZONE;

      // A clear, recoverable error: the model can read it and retry.
      if (!isValidTimezone(zone)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown time zone "${zone}". Use an IANA name such as "Asia/Karachi", "Europe/London" or "America/New_York", or omit timezone for UTC.`,
            },
          ],
        };
      }

      const now = new Date();
      const localTime = new Intl.DateTimeFormat("en-GB", {
        timeZone: zone,
        dateStyle: "full",
        timeStyle: "long",
      }).format(now);
      const utcOffset =
        new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
          .formatToParts(now)
          .find((part) => part.type === "timeZoneName")?.value ?? "GMT";

      const result = { timezone: zone, localTime, utcOffset, iso: now.toISOString() };
      return {
        content: [{ type: "text", text: `It is ${localTime} in ${zone}.` }],
        structuredContent: result,
      };
    },
  );
}
