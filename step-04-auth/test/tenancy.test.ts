import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createNote, deleteNote, getNote, listNotes } from "../src/notes/store";
import { migrateTestDatabase } from "./database";
import { type SignedIn, signUpAndGetToken, withToken } from "./oauth";

beforeAll(migrateTestDatabase);

const PROTOCOL_VERSION = "2026-07-28";

type RpcReply = {
  result?: {
    isError?: boolean;
    content?: { text?: string }[];
    structuredContent?: Record<string, unknown>;
    resources?: { uri: string }[];
    contents?: { text?: string }[];
  };
  error?: { code: number; message: string };
};

/** Sends one MCP request to /mcp as `user`, with their own access token. */
async function rpc(user: SignedIn, method: string, params: Record<string, unknown>, name?: string): Promise<RpcReply> {
  const request = new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": method,
      ...(name ? { "Mcp-Name": name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "tenancy-test", version: "1.0.0" },
        },
      },
    }),
  });
  const response = await exports.default.fetch(withToken(request, user.accessToken));
  const text = await response.text();
  const json = response.headers.get("Content-Type")?.includes("text/event-stream")
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("")
    : text;
  return JSON.parse(json) as RpcReply;
}

const callTool = (user: SignedIn, name: string, args: Record<string, unknown>) =>
  rpc(user, "tools/call", { name, arguments: args }, name);

/** Puts `user` into `orgId` with `role`, the way an admin invite would end up. */
async function addMember(user: SignedIn, orgId: string, role: "admin" | "member"): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(crypto.randomUUID(), orgId, user.userId, role, new Date().toISOString())
    .run();
}

describe("notes are private to each user", () => {
  it("one user can't read, list, delete or open another user's note", async () => {
    const [alice, bob] = await Promise.all([signUpAndGetToken("Alice Owner"), signUpAndGetToken("Bob Other")]);

    const created = await callTool(alice, "create_note", {
      title: "Alice's secret pricing",
      body: "Karachi Foods gets 12% off.",
      category: "general",
    });
    expect(created.result?.isError).toBeFalsy();
    const id = String(created.result?.structuredContent?.id);

    // Alice can read her own note.
    expect((await callTool(alice, "get_note", { id })).result?.structuredContent?.id).toBe(id);

    // Bob, with the exact ID, gets "not found": the key includes the caller.
    const read = await callTool(bob, "get_note", { id });
    expect(read.result?.isError).toBe(true);
    expect(read.result?.content?.[0]?.text).toContain(`No note with ID ${id}`);

    // Bob's list doesn't show it.
    const bobsList = (await callTool(bob, "list_notes", {})).result?.structuredContent?.notes as { id: string }[];
    expect(bobsList.some((n) => n.id === id)).toBe(false);

    // Bob can't delete it...
    const del = await callTool(bob, "delete_note", { id });
    expect(del.result?.isError).toBe(true);
    // ...and it is still there for Alice.
    expect((await callTool(alice, "get_note", { id })).result?.isError).toBeFalsy();

    // The resources view is scoped the same way.
    const resources = (await rpc(bob, "resources/list", {})).result?.resources ?? [];
    expect(resources.some((r) => r.uri === `note://${id}`)).toBe(false);
    const opened = await rpc(bob, "resources/read", { uri: `note://${id}` }, `note://${id}`);
    expect(opened.error).toBeDefined();
    expect(opened.result?.contents).toBeUndefined();
  });

  it("keeps notes apart even for two users in the same company", async () => {
    // Straight at the store: same company, different users.
    const orgId = crypto.randomUUID();
    const alice = { orgId, userId: "alice" };
    const carol = { orgId, userId: "carol" };
    const note = await createNote(env.NOTES, alice, {
      title: "Team call",
      body: "Only mine.",
      category: "call",
      customer: null,
    });

    // The key really is org:<orgId>:user:<userId>:note:<noteId>.
    expect(await env.NOTES.get(`org:${orgId}:user:alice:note:${note.id}`)).not.toBeNull();

    // Same company is not enough: notes belong to a user.
    expect(await getNote(env.NOTES, carol, note.id)).toBeNull();
    expect((await listNotes(env.NOTES, carol, { limit: 50 })).notes).toEqual([]);
    expect(await deleteNote(env.NOTES, carol, note.id)).toBeNull();
    expect(await getNote(env.NOTES, alice, note.id)).not.toBeNull();
  });
});

describe("list_company_members is for admins only", () => {
  it("gives a member a clear 403 error and reads nothing", async () => {
    const user = await signUpAndGetToken("Mona Member");
    // Demote them in their own company; the role is read again on the next call.
    await env.DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`)
      .bind(user.userId, user.orgId)
      .run();

    const reply = await callTool(user, "list_company_members", {});
    expect(reply.error).toBeUndefined(); // a tool error the model can read, not a protocol error
    expect(reply.result?.isError).toBe(true);
    const text = reply.result?.content?.[0]?.text ?? "";
    expect(text).toContain("403 Forbidden");
    expect(text).toContain("only company admins");
    expect(text).not.toContain(user.email);
  });

  it("lists the admin's own company, and no one else's", async () => {
    const [admin, outsider, teammate] = await Promise.all([
      signUpAndGetToken("Adam Admin"),
      signUpAndGetToken("Olga Outsider"),
      signUpAndGetToken("Tariq Teammate"),
    ]);
    await addMember(teammate, admin.orgId, "member");

    const reply = await callTool(admin, "list_company_members", {});
    expect(reply.result?.isError).toBeFalsy();
    const members = reply.result?.structuredContent?.members as { userId: string; role: string; email: string }[];
    expect(members.map((m) => m.userId).sort()).toEqual([admin.userId, teammate.userId].sort());
    expect(members.find((m) => m.userId === admin.userId)?.role).toBe("admin");
    expect(members.find((m) => m.userId === teammate.userId)?.role).toBe("member");
    expect(members.some((m) => m.userId === outsider.userId)).toBe(false);
  });
});
