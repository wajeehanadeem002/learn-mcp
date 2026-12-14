import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { migrateTestDatabase } from "./database";
import { signUpAndGetToken, withToken } from "./oauth";

beforeAll(migrateTestDatabase);

// Add a test-only tool that returns getTenant(), so the tests can see exactly
// what a tool handler sees. Every tool reads its company from getTenant().
vi.mock("../src/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/server")>();
  const { getTenant } = await import("../src/tenant");
  return {
    ...actual,
    createServer: () => {
      const server = actual.createServer();
      server.registerTool(
        "whoami_test",
        { description: "Test only: returns the caller's tenant context.", inputSchema: z.object({}) },
        async () => ({ content: [{ type: "text", text: JSON.stringify(getTenant()) }] }),
      );
      return server;
    },
  };
});

const PROTOCOL_VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "auth-test", version: "1.0.0" },
};

function mcpRequest(method: string, params: Record<string, unknown> = {}, name?: string): Request {
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": method,
      ...(name ? { "Mcp-Name": name } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
  });
}

async function readBody(response: Response): Promise<{ result?: { content?: { text: string }[] }; error?: { message: string } }> {
  const text = await response.text();
  const json = response.headers.get("Content-Type")?.includes("text/event-stream")
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("")
    : text;
  return JSON.parse(json) as { result?: { content?: { text: string }[] }; error?: { message: string } };
}

/** Calls the test tool as `accessToken` and returns the identity it saw, or the HTTP status if refused. */
async function whoami(accessToken: string): Promise<{ status: number; identity?: Record<string, unknown> }> {
  const response = await exports.default.fetch(
    withToken(mcpRequest("tools/call", { name: "whoami_test", arguments: {} }, "whoami_test"), accessToken),
  );
  if (response.status !== 200) return { status: response.status };
  const body = await readBody(response);
  return { status: 200, identity: JSON.parse(body.result?.content?.[0]?.text ?? "{}") as Record<string, unknown> };
}

describe("the /mcp guard", () => {
  it("answers 401 with discovery info when there is no token", async () => {
    const response = await exports.default.fetch(mcpRequest("tools/list"));
    expect(response.status).toBe(401);

    // The header that tells Claude and ChatGPT where to start signing in.
    const challenge = response.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
    expect(metadataUrl).toBeDefined();

    // Following it leads to this server's resource and its auth server.
    const metadata = (await (await exports.default.fetch(new Request(metadataUrl!))).json()) as {
      resource: string;
      authorization_servers: string[];
    };
    expect(metadata.resource).toBe("http://localhost/mcp");
    expect(metadata.authorization_servers).toEqual(["http://localhost/api/auth"]);
  });

  it("answers 401 for a token that isn't one of ours", async () => {
    const response = await exports.default.fetch(withToken(mcpRequest("tools/list"), "not-a-real-token"));
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
  });

  it("answers 401 for a token that was not issued for this /mcp", async () => {
    const elsewhere = await signUpAndGetToken("Wrong Audience", { forMcp: false });
    const response = await exports.default.fetch(withToken(mcpRequest("tools/list"), elsewhere.accessToken));
    expect(response.status).toBe(401);
  });

  it("lets a signed-in member through", async () => {
    const user = await signUpAndGetToken("Member One");
    const response = await exports.default.fetch(withToken(mcpRequest("tools/list"), user.accessToken));
    expect(response.status).toBe(200);
  });
});

describe("the tenant context a tool handler sees", () => {
  it("is the token's user and company, with the role from the database and a request ID", async () => {
    const user = await signUpAndGetToken("Ayesha Admin");
    const seen = await whoami(user.accessToken);
    expect(seen.status).toBe(200);
    // A new user is the admin of the personal company they get at sign-up,
    // and a company with no tenants row is on the shared tier.
    expect(seen.identity).toEqual({
      orgId: user.orgId,
      userId: user.userId,
      role: "admin",
      tier: "shared",
      database: "HYPERDRIVE",
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
  });

  it("is resolved once per request: each call gets its own request ID", async () => {
    const user = await signUpAndGetToken("Rida Requests");
    const [first, second] = [await whoami(user.accessToken), await whoami(user.accessToken)];
    expect(first.identity?.requestId).not.toBe(second.identity?.requestId);
  });

  it("keeps two users apart", async () => {
    const [a, b] = await Promise.all([signUpAndGetToken("User A"), signUpAndGetToken("User B")]);
    const [seenA, seenB] = await Promise.all([whoami(a.accessToken), whoami(b.accessToken)]);
    expect(seenA.identity?.userId).toBe(a.userId);
    expect(seenB.identity?.userId).toBe(b.userId);
    expect(seenA.identity?.orgId).not.toBe(seenB.identity?.orgId);
  });

  it("reads the role on every request, so a demotion counts on the next call", async () => {
    const user = await signUpAndGetToken("Soon Demoted");
    expect((await whoami(user.accessToken)).identity?.role).toBe("admin");

    await env.DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`)
      .bind(user.userId, user.orgId)
      .run();

    // Same token, next call: the new role already applies.
    expect((await whoami(user.accessToken)).identity?.role).toBe("member");
  });

  it("refuses a user removed from the company, even with an unexpired token", async () => {
    const user = await signUpAndGetToken("Soon Removed");
    expect((await whoami(user.accessToken)).status).toBe(200);

    await env.DB.prepare(`DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?`)
      .bind(user.userId, user.orgId)
      .run();

    const response = await exports.default.fetch(withToken(mcpRequest("tools/list"), user.accessToken));
    expect(response.status).toBe(403);
    expect((await readBody(response)).error?.message).toContain("not a member");
  });
});
