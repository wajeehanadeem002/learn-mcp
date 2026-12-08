import { exports } from "cloudflare:workers";
import { withToken } from "../oauth";

/**
 * Test helpers for talking to /mcp the way a 2026-07-28 client does: no
 * session, every request carries its protocol version, method and (for
 * tools/call) the tool name in headers, plus the per-request _meta envelope.
 */

export const PROTOCOL_VERSION = "2026-07-28";

export type RpcReply = {
  id: number;
  result?: {
    isError?: boolean;
    content?: { type: string; text?: string }[];
    structuredContent?: Record<string, unknown>;
    tools?: ListedTool[];
  };
  error?: { code: number; message: string };
};

export type ListedTool = {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: { properties?: Record<string, unknown>; additionalProperties?: unknown };
  outputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
};

export function mcpRequest(method: string, params: Record<string, unknown> = {}, id = 1, name?: string): Request {
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      // A Request built in a test has no Host header, and createMcpHandler
      // refuses requests without one (it guards against DNS rebinding).
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": method,
      ...(name ? { "Mcp-Name": name } : {}),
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
          "io.modelcontextprotocol/clientInfo": { name: "step-09-tests", version: "1.0.0" },
        },
      },
    }),
  });
}

/** Reads a JSON-RPC response, whether it came back as JSON or as one SSE event. */
export async function readJsonRpc(response: Response): Promise<RpcReply> {
  const text = await response.text();
  if (response.headers.get("Content-Type")?.includes("text/event-stream")) {
    const data = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .join("");
    return JSON.parse(data) as RpcReply;
  }
  return JSON.parse(text) as RpcReply;
}

/** Calls one tool as the user who owns `accessToken`. */
export async function callTool(accessToken: string, name: string, args: Record<string, unknown>, id = 1): Promise<RpcReply> {
  const request = mcpRequest("tools/call", { name, arguments: args }, id, name);
  return readJsonRpc(await exports.default.fetch(withToken(request, accessToken)));
}

export async function listTools(accessToken: string): Promise<ListedTool[]> {
  const reply = await readJsonRpc(await exports.default.fetch(withToken(mcpRequest("tools/list"), accessToken)));
  return reply.result?.tools ?? [];
}

/** Asserts nothing; returns the structured result of a successful tool call, or throws with the error text. */
export function structured<T>(reply: RpcReply): T {
  if (reply.error || reply.result?.isError) {
    throw new Error(`Tool failed: ${reply.error?.message ?? reply.result?.content?.[0]?.text}`);
  }
  return reply.result?.structuredContent as T;
}

/** The text of a tool error (a result with isError, not a protocol error). */
export function errorText(reply: RpcReply): string {
  if (reply.error) throw new Error(`Expected a tool error, got a protocol error: ${reply.error.message}`);
  if (!reply.result?.isError) throw new Error("Expected a tool error, but the call succeeded.");
  return reply.result.content?.[0]?.text ?? "";
}
