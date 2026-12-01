import { exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

// Records every McpServer the Worker creates. vi.hoisted runs before the mock
// below, so the mock can use this list.
const createdServers = vi.hoisted(() => [] as object[]);

// Replace McpServer with a subclass that records each new instance. The Worker
// runs in the same isolate as this test, so it picks up the mock too.
vi.mock("@modelcontextprotocol/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@modelcontextprotocol/server")>();
  class RecordingMcpServer extends actual.McpServer {
    constructor(...args: ConstructorParameters<typeof actual.McpServer>) {
      super(...args);
      createdServers.push(this);
    }
  }
  return { ...actual, McpServer: RecordingMcpServer };
});

const PROTOCOL_VERSION = "2026-07-28";

// Twenty different people, so a mixed-up response is easy to spot.
const NAMES = [
  "Ada", "Bilal", "Chen", "Dalia", "Emeka", "Fatima", "Goran", "Hana", "Ivan", "Jia",
  "Kofi", "Layla", "Mateo", "Nadia", "Omar", "Priya", "Quinn", "Rafael", "Sana", "Tomas",
];

/** Builds one stateless tools/call request, as a 2026-07-28 client sends it. */
function greetRequest(id: number, name: string): Request {
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      // A Request built in a test has no Host header, and createMcpHandler
      // refuses requests without one (it guards against DNS rebinding).
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      // With no session, every request names its protocol version and method.
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": "greet",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "greet",
        arguments: { name },
        // The per-request envelope that replaced the initialize handshake.
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "stateless-test", version: "1.0.0" },
        },
      },
    }),
  });
}

type GreetResponse = {
  id: number;
  result?: { structuredContent?: { greeting?: string }; isError?: boolean };
  error?: unknown;
};

/** Reads a JSON-RPC response, whether it came back as JSON or as one SSE event. */
async function readJsonRpc(response: Response): Promise<GreetResponse> {
  const text = await response.text();
  if (response.headers.get("Content-Type")?.includes("text/event-stream")) {
    const data = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .join("");
    return JSON.parse(data) as GreetResponse;
  }
  return JSON.parse(text) as GreetResponse;
}

describe("stateless /mcp", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    // Fire all 20 at once, so the requests overlap inside the same Worker.
    const responses = await Promise.all(
      NAMES.map((name, i) => exports.default.fetch(greetRequest(i + 1, name))),
    );

    const bodies = await Promise.all(responses.map(readJsonRpc));

    bodies.forEach((body, i) => {
      const name = NAMES[i]!;
      expect(responses[i]!.status).toBe(200);
      expect(body.error).toBeUndefined();
      expect(body.result?.isError).toBeFalsy();
      // Each reply matches its own request id and carries only its own name.
      expect(body.id).toBe(i + 1);
      const greeting = body.result?.structuredContent?.greeting ?? "";
      expect(greeting).toBe(`Hello, ${name}! Welcome to Stockroom.`);
      for (const other of NAMES) {
        if (other !== name) expect(greeting).not.toContain(other);
      }
    });
  });

  it("builds a new McpServer for every request, never a shared one", async () => {
    // Today's tools would still answer correctly from a shared server, so the
    // test above can't catch one. Once tools depend on the caller (step 4 on),
    // a shared server leaks one user's tools to the next. So count instances.
    createdServers.length = 0;

    await Promise.all(
      NAMES.map(async (name, i) => {
        const response = await exports.default.fetch(greetRequest(i + 1, name));
        await response.text(); // finish the request before counting
      }),
    );

    // One server per request, and all different objects.
    expect(createdServers).toHaveLength(NAMES.length);
    expect(new Set(createdServers).size).toBe(NAMES.length);
  });

  it("returns 404 for paths other than /mcp", async () => {
    const response = await exports.default.fetch(new Request("http://localhost/"));
    expect(response.status).toBe(404);
  });
});
