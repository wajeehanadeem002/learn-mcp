import { env, exports } from "cloudflare:workers";
import { InMemoryServerEventBus } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { migrateTestDatabase } from "./database";
import { signUpAndGetToken, withToken } from "./oauth";

// From step 04, /mcp needs a valid access token. Every test here acts as one
// signed-in user, who gets a token through the real sign-in flow once.
let accessToken = "";
// The test user's KV key prefix, for the test that plants a broken value.
let notePrefix = "";
beforeAll(async () => {
  await migrateTestDatabase();
  const user = await signUpAndGetToken("Notes Tester");
  accessToken = user.accessToken;
  notePrefix = `org:${user.orgId}:user:${user.userId}:note:`;
});

/** Sends a request to /mcp with the test user's token, as an MCP client does. */
function fetchMcp(request: Request): Promise<Response> {
  return exports.default.fetch(withToken(request, accessToken));
}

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

// Twenty different customers, so a mixed-up response is easy to spot.
const CUSTOMERS = [
  "Ada Foods", "Bilal Traders", "Chen Supply", "Dalia Mart", "Emeka Stores", "Fatima Foods",
  "Goran Goods", "Hana Retail", "Ivan Imports", "Jia Wholesale", "Kofi Kitchens", "Layla Linens",
  "Mateo Market", "Nadia Naturals", "Omar Outlets", "Priya Provisions", "Quinn Grocers",
  "Rafael Retail", "Sana Stores", "Tomas Trading",
];

/** Builds one stateless tools/call request, as a 2026-07-28 client sends it. */
function toolCall(id: number, name: string, args: Record<string, unknown>): Request {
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
      "Mcp-Name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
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

type ToolResponse = {
  id: number;
  result?: {
    structuredContent?: Record<string, unknown>;
    content?: { type: string; text?: string }[];
    isError?: boolean;
  };
  error?: unknown;
};

/** Reads a JSON-RPC response, whether it came back as JSON or as one SSE event. */
async function readJsonRpc(response: Response): Promise<ToolResponse> {
  const text = await response.text();
  if (response.headers.get("Content-Type")?.includes("text/event-stream")) {
    const data = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .join("");
    return JSON.parse(data) as ToolResponse;
  }
  return JSON.parse(text) as ToolResponse;
}

/** Sends one tool call to the Worker and returns the parsed JSON-RPC reply. */
async function call(id: number, name: string, args: Record<string, unknown>): Promise<ToolResponse> {
  return readJsonRpc(await fetchMcp(toolCall(id, name, args)));
}

function createArgs(customer: string) {
  return { title: `Call with ${customer}`, body: `Spoke to ${customer} about the price list.`, category: "call", customer };
}

describe("stateless /mcp", () => {
  it("answers 20 concurrent create_note calls, each with its own note", async () => {
    // Fire all 20 at once, so the requests overlap inside the same Worker.
    const bodies = await Promise.all(
      CUSTOMERS.map((customer, i) => call(i + 1, "create_note", createArgs(customer))),
    );

    const ids = new Set<string>();
    bodies.forEach((body, i) => {
      const customer = CUSTOMERS[i]!;
      expect(body.error).toBeUndefined();
      expect(body.result?.isError).toBeFalsy();
      // Each reply matches its own request id and carries only its own customer.
      expect(body.id).toBe(i + 1);
      const note = body.result?.structuredContent ?? {};
      expect(note.customer).toBe(customer);
      expect(note.title).toBe(`Call with ${customer}`);
      ids.add(String(note.id));
    });
    expect(ids.size).toBe(CUSTOMERS.length);
  });

  it("builds a new McpServer for every request, never a shared one", async () => {
    // A shared server would still answer correctly today, so the test above
    // can't catch one. Once tools depend on the caller (step 4 on), a shared
    // server leaks one user's tools to the next. So count instances.
    createdServers.length = 0;

    await Promise.all(CUSTOMERS.map((_, i) => call(i + 1, "list_notes", {})));

    // One server per request, and all different objects.
    expect(createdServers).toHaveLength(CUSTOMERS.length);
    expect(new Set(createdServers).size).toBe(CUSTOMERS.length);
  });

  it("returns 404 for paths other than /mcp", async () => {
    const response = await exports.default.fetch(new Request("http://localhost/"));
    expect(response.status).toBe(404);
  });
});

type ListedTool = {
  name: string;
  title?: string;
  outputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
};

/** Asks the Worker for its tool list, the way a client does when it connects. */
async function listTools(): Promise<ListedTool[]> {
  const request = new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "stateless-test", version: "1.0.0" },
        },
      },
    }),
  });
  const body = (await readJsonRpc(await fetchMcp(request))) as unknown as {
    result: { tools: ListedTool[] };
  };
  return body.result.tools;
}

describe("what clients see in tools/list", () => {
  // Hosts decide on approval prompts from these hints, so a typo here changes
  // what the user is asked. Pin them down.
  const expected = {
    list_notes: { readOnlyHint: true, destructiveHint: false },
    get_note: { readOnlyHint: true, destructiveHint: false },
    create_note: { readOnlyHint: false, destructiveHint: false },
    delete_note: { readOnlyHint: false, destructiveHint: true },
    list_company_members: { readOnlyHint: true, destructiveHint: false },
  };

  it("lists exactly the four notes tools and list_company_members, each with a title, output schema and the right hints", async () => {
    const tools = await listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(expected).sort());

    for (const tool of tools) {
      const hints = expected[tool.name as keyof typeof expected];
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.outputSchema, tool.name).toBeDefined();
      expect(tool.annotations, tool.name).toMatchObject(hints);
    }
  });

  it("returns a short text summary next to the structured result", async () => {
    const created = await call(1, "create_note", createArgs("Lahore Grocers"));
    const text = created.result?.content?.[0]?.text ?? "";
    const id = String(created.result?.structuredContent?.id);
    // The text names the new ID, so a client that only shows text still works.
    expect(text).toContain(id);
    expect(text.length).toBeLessThan(200);
  });
});

describe("notes in KV", () => {
  it("keeps a note between requests: create, get, list, delete", async () => {
    // Each call below is a separate request with a fresh McpServer, so the note
    // can only survive if it lives in KV, not in a variable.
    const created = await call(1, "create_note", createArgs("Karachi Foods"));
    const id = String(created.result?.structuredContent?.id);

    const fetched = await call(2, "get_note", { id });
    expect(fetched.result?.isError).toBeFalsy();
    expect(fetched.result?.structuredContent?.body).toBe("Spoke to Karachi Foods about the price list.");

    const listed = await call(3, "list_notes", { limit: 50 });
    const notes = (listed.result?.structuredContent?.notes ?? []) as { id: string; body?: string }[];
    const summary = notes.find((n) => n.id === id);
    expect(summary).toBeDefined();
    expect(summary?.body).toBeUndefined(); // list returns summaries, not text

    const deleted = await call(4, "delete_note", { id });
    expect(deleted.result?.isError).toBeFalsy();

    const gone = await call(5, "get_note", { id });
    expect(gone.result?.isError).toBe(true);
    expect(gone.result?.content?.[0]?.text).toContain("list_notes");
  });

  it("pages through notes with a cursor", async () => {
    await Promise.all([1, 2, 3].map((i) => call(i, "create_note", createArgs(`Page Customer ${i}`))));

    const first = await call(10, "list_notes", { limit: 2 });
    const page1 = first.result?.structuredContent as { notes: unknown[]; nextCursor: string | null };
    expect(page1.notes).toHaveLength(2);
    expect(page1.nextCursor).not.toBeNull();

    const second = await call(11, "list_notes", { limit: 2, cursor: page1.nextCursor });
    expect(second.result?.isError).toBeFalsy();
  });

});

/** Asserts a reply is a tool error (not a protocol error) and returns its text. */
function errorText(r: ToolResponse): string {
  expect(r.error).toBeUndefined(); // a JSON-RPC error would be opaque to the model
  expect(r.result?.isError).toBe(true);
  return r.result?.content?.[0]?.text ?? "";
}

describe("errors the model can act on", () => {
  it("says a missing note wasn't found and points to list_notes", async () => {
    const id = crypto.randomUUID();
    const read = errorText(await call(1, "get_note", { id }));
    const del = errorText(await call(2, "delete_note", { id }));
    expect(read).toContain(id);
    expect(read).toContain("list_notes");
    expect(del).toContain("nothing was deleted");
    expect(del).toContain("list_notes");
  });

  it.each([
    ["get_note", { id: "note-1" }, "Call list_notes to find it"],
    ["create_note", { ...createArgs("X"), category: "email" }, "one of: call, meeting, follow_up, general"],
    ["create_note", { body: "No title here" }, "title is required"],
    ["create_note", { ...createArgs("X"), title: "   " }, "title must not be empty"],
    ["create_note", { ...createArgs("X"), title: "x".repeat(101) }, "at most 100 characters"],
    ["list_notes", { limit: 500 }, "Use nextCursor"],
  ])("rejects bad input to %s with a message that says how to fix it", async (tool, args, hint) => {
    expect(errorText(await call(1, tool, args))).toContain(hint);
  });

  it("tells the model to start over when a cursor gets nothing", async () => {
    const r = await call(1, "list_notes", { cursor: "not-a-real-cursor" });
    // Local KV returns an empty page for an unknown cursor; deployed KV may
    // reject it instead. Either way the text must say how to recover.
    const text = r.result?.content?.[0]?.text ?? "";
    expect(text).toContain("without a cursor");
  });

  it("reports a storage fault as retryable, not as 'not found'", async () => {
    // A value that isn't a valid note, as if KV handed back something broken.
    const id = crypto.randomUUID();
    await env.NOTES.put(`${notePrefix}${id}`, "this is not JSON");
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});

    const text = errorText(await call(1, "get_note", { id }));
    expect(text).toContain("temporarily unavailable");
    expect(text).toContain("Nothing was changed");
    expect(text).not.toContain("No note with ID"); // a fault must not look like a missing note
    expect(errorLog).toHaveBeenCalled(); // the real error is logged for us
    errorLog.mockRestore();
  });

  it("warns against a blind retry when a save fails", async () => {
    const put = vi.spyOn(env.NOTES, "put").mockRejectedValueOnce(new Error("KV is down"));
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});

    const text = errorText(await call(1, "create_note", createArgs("Faisalabad Foods")));
    expect(text).toContain("call list_notes to check before trying again");
    expect(text).not.toContain("KV is down"); // internal details stay out of the reply

    put.mockRestore();
    errorLog.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Step 03: resources and prompts
// ---------------------------------------------------------------------------

type RpcReply = { id: number; result?: Record<string, unknown>; error?: { code: number; message: string } };

/** Sends any MCP request (not only tools/call) with the per-request envelope. */
async function rpc(method: string, params: Record<string, unknown> = {}, id = 1): Promise<RpcReply> {
  // prompts/get must repeat params.name, and resources/read params.uri, in the
  // Mcp-Name header; the transport rejects a request where they disagree.
  const name = params.name ?? params.uri;
  const request = new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": method,
      ...(typeof name === "string" ? { "Mcp-Name": name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "stateless-test", version: "1.0.0" },
        },
      },
    }),
  });
  return (await readJsonRpc(await fetchMcp(request))) as unknown as RpcReply;
}

type ListedResource = { uri: string; name: string; title?: string; mimeType?: string };

async function listResources(): Promise<ListedResource[]> {
  const reply = await rpc("resources/list");
  expect(reply.error).toBeUndefined();
  return (reply.result?.resources ?? []) as ListedResource[];
}

describe("notes as resources", () => {
  it("offers the note://{id} template", async () => {
    const reply = await rpc("resources/templates/list");
    const templates = (reply.result?.resourceTemplates ?? []) as { uriTemplate: string; mimeType?: string }[];
    expect(templates.map((t) => t.uriTemplate)).toContain("note://{id}");
  });

  it("lists a new note, reads it as markdown, and drops it after delete", async () => {
    const created = await call(1, "create_note", createArgs("Multan Mills"));
    const id = String(created.result?.structuredContent?.id);
    const uri = `note://${id}`;

    const listed = (await listResources()).find((r) => r.uri === uri);
    expect(listed?.title).toBe("Call with Multan Mills");
    expect(listed?.mimeType).toBe("text/markdown");

    const read = await rpc("resources/read", { uri });
    const contents = (read.result?.contents ?? []) as { uri: string; mimeType: string; text: string }[];
    expect(contents).toHaveLength(1);
    expect(contents[0]?.mimeType).toBe("text/markdown");
    expect(contents[0]?.text).toContain("# Call with Multan Mills");
    expect(contents[0]?.text).toContain("Spoke to Multan Mills about the price list.");

    await call(2, "delete_note", { id });
    expect((await listResources()).some((r) => r.uri === uri)).toBe(false);
  });

  it.each([
    ["a note that doesn't exist", `note://${"00000000-0000-4000-8000-000000000000"}`],
    ["an ID that isn't a UUID", "note://not-a-note"],
  ])("returns an error, not empty contents, for %s", async (_label, uri) => {
    const reply = await rpc("resources/read", { uri });
    expect(reply.result).toBeUndefined();
    // The 2026-07-28 spec uses -32602 for "resource not found"; -32002 is the
    // older code clients still accept. Anything else is a different fault.
    expect([-32602, -32002]).toContain(reply.error?.code);
  });
});

describe("the summarize_notes prompt", () => {
  it("is listed with an optional tag argument", async () => {
    const reply = await rpc("prompts/list");
    const prompts = (reply.result?.prompts ?? []) as {
      name: string;
      arguments?: { name: string; required?: boolean }[];
    }[];
    const prompt = prompts.find((p) => p.name === "summarize_notes");
    expect(prompt).toBeDefined();
    const tag = prompt?.arguments?.find((a) => a.name === "tag");
    expect(tag).toBeDefined();
    expect(tag?.required).toBeFalsy();
  });

  it("builds messages that point the model to the notes tools and resources", async () => {
    const reply = await rpc("prompts/get", { name: "summarize_notes", arguments: { tag: "follow_up" } });
    const messages = (reply.result?.messages ?? []) as { role: string; content: { type: string; text: string } }[];
    expect(messages[0]?.role).toBe("user");
    const text = messages[0]?.content.text ?? "";
    expect(text).toContain('"follow_up"');
    expect(text).toContain("list_notes");
    expect(text).toContain("note://{id}");
  });

  it("works without a tag", async () => {
    const reply = await rpc("prompts/get", { name: "summarize_notes", arguments: {} });
    const messages = (reply.result?.messages ?? []) as { content: { text: string } }[];
    expect(messages[0]?.content.text).toContain("all of my notes");
  });

  it("rejects a tag that isn't a category", async () => {
    const reply = await rpc("prompts/get", { name: "summarize_notes", arguments: { tag: "urgent" } });
    expect(reply.error?.code).toBe(-32602);
  });
});

describe("resource list-changed notifications", () => {
  // The real path is: create_note -> handler.notify.resourcesChanged() -> the
  // handler's event bus -> every open subscriptions/listen stream. The test
  // runtime won't let one request write to another request's open stream, so
  // here we watch the bus itself. NOTES.md shows the full stream with curl.
  async function published(run: () => Promise<unknown>): Promise<unknown[]> {
    const publish = vi.spyOn(InMemoryServerEventBus.prototype, "publish");
    try {
      await run();
      return publish.mock.calls.map(([event]) => event);
    } finally {
      publish.mockRestore();
    }
  }

  it("announces a change when a note is created and when it is deleted", async () => {
    let id = "";
    const onCreate = await published(async () => {
      const created = await call(1, "create_note", createArgs("Sialkot Sports"));
      id = String(created.result?.structuredContent?.id);
    });
    expect(onCreate).toEqual([{ kind: "resources_list_changed" }]);

    const onDelete = await published(() => call(2, "delete_note", { id }));
    expect(onDelete).toEqual([{ kind: "resources_list_changed" }]);
  });

  it("stays quiet when nothing changed", async () => {
    const events = await published(async () => {
      await call(1, "list_notes", {});
      await call(2, "delete_note", { id: crypto.randomUUID() }); // not found, nothing deleted
      await call(3, "create_note", { body: "no title" }); // rejected by the schema
    });
    expect(events).toEqual([]);
  });
});
