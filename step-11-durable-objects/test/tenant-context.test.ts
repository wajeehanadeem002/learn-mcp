import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { migrateTestDatabase } from "./database";
import { type SignedIn, signUpAndGetToken, withToken } from "./oauth";
import { callTool, errorText, listTools, mcpRequest, readJsonRpc, structured } from "./support/mcp";
import { seedTestCompany } from "./support/seed";

/**
 * Negative tests for the tenant context (step 7, instruction 3). Each one
 * tries a way to act for a company, or with rights, the caller no longer has,
 * and passes only if the server refuses.
 */

beforeAll(migrateTestDatabase);

async function addMember(user: SignedIn, orgId: string, role: "admin" | "member"): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(crypto.randomUUID(), orgId, user.userId, role, new Date().toISOString())
    .run();
}

async function setRole(user: SignedIn, orgId: string, role: "admin" | "member"): Promise<void> {
  await env.DB.prepare(`UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?`)
    .bind(role, user.userId, orgId)
    .run();
}

async function removeMember(user: SignedIn, orgId: string): Promise<void> {
  await env.DB.prepare(`DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?`).bind(user.userId, orgId).run();
}

/** A tools/call that returns the HTTP status as well as the body. */
async function rawToolCall(accessToken: string, name: string, args: Record<string, unknown>) {
  const response = await exports.default.fetch(withToken(mcpRequest("tools/call", { name, arguments: args }, 1, name), accessToken));
  return { status: response.status, body: await readJsonRpc(response) };
}

/** Arguments every tool accepts, so the only problem in a call is the extra field under test. */
const VALID_ARGS: Record<string, Record<string, unknown>> = {
  describe_schema: {},
  answer_business_question: { question: "monthly_revenue" },
  compare_designs: { comparison: "customer_cities" },
  list_orders: {},
  get_sales_summary: { group_by: "month" },
  search_sales_policy: { question: "Can I give a new customer a discount?" },
  find_products: { need: "a light for reading at a desk" },
  create_order: { customer_id: 1, lines: [{ product_id: 1, quantity: 1 }] },
  open_order_form: {},
  add_to_draft: { customer_id: 1 },
  view_draft: {},
  clear_draft: {},
  submit_draft: {},
  list_company_members: {},
  list_my_companies: {},
  get_company_settings: {},
  update_company_settings: { currency: "EUR" },
  update_company_playbook: { product_terms: "Valid args terms." },
  invite_member: { email: "valid-args@example.com" },
  remove_member: { email: "valid-args@example.com" },
  add_policy_document: { document_id: "valid-args", text: "# Valid args\n\n1. A rule." },
};

describe("a removed member's token", () => {
  it("is refused on the next call, for every tool, even though the token hasn't expired", async () => {
    const user = await signUpAndGetToken("Rafi Removed");
    await seedTestCompany(user.orgId);
    expect((await rawToolCall(user.accessToken, "describe_schema", {})).status).toBe(200);

    await removeMember(user, user.orgId);

    for (const [tool, args] of Object.entries(VALID_ARGS)) {
      const { status, body } = await rawToolCall(user.accessToken, tool, args);
      expect(status, tool).toBe(403);
      expect(body.error?.message, tool).toContain("not a member");
      expect(body.result, tool).toBeUndefined(); // no tool ran, so nothing was read or written
    }
  }, 120_000);

  it("does not fall back to another company the user still belongs to", async () => {
    const [user, other] = await Promise.all([signUpAndGetToken("Zara Two Companies"), signUpAndGetToken("Omar Other")]);
    await seedTestCompany(other.orgId);
    // Still a member of `other`'s company, but the token speaks for the user's own company only.
    await addMember(user, other.orgId, "admin");
    await removeMember(user, user.orgId);

    const { status } = await rawToolCall(user.accessToken, "answer_business_question", { question: "monthly_revenue" });
    expect(status).toBe(403);
  });
});

describe("a demoted admin", () => {
  it("loses admin rights on the next call with the same token", async () => {
    const [admin, teammate] = await Promise.all([signUpAndGetToken("Dina Demoted"), signUpAndGetToken("Tamsin Teammate")]);
    await addMember(teammate, admin.orgId, "member");

    // As admin: the admin tool works and shows the teammate.
    const before = structured<{ members: { userId: string }[] }>(await callTool(admin.accessToken, "list_company_members", {}));
    expect(before.members.map((m) => m.userId)).toContain(teammate.userId);

    await setRole(admin, admin.orgId, "member");

    // Same token, next call: refused as a member, and nothing about the teammate leaks.
    const text = errorText(await callTool(admin.accessToken, "list_company_members", {}));
    expect(text).toContain("403 Forbidden");
    expect(text).not.toContain(teammate.email);

    // Still a member, so the company's data stays available: the role limits what they do, not which company.
    const reply = await callTool(admin.accessToken, "describe_schema", {});
    expect(reply.result?.isError).toBeFalsy();
  });
});

describe("a tool argument that names another company or user", () => {
  it("is refused by every tool, and none of them takes such a field", async () => {
    const [caller, victim] = await Promise.all([signUpAndGetToken("Cara Caller"), signUpAndGetToken("Vik Victim")]);
    await seedTestCompany(victim.orgId);

    const tools = await listTools(caller.accessToken);
    // Every registered tool is covered here, so a new tool can't skip this test.
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(VALID_ARGS).sort());

    for (const tool of tools) {
      const fields = Object.keys(tool.inputSchema?.properties ?? {});
      expect(fields.filter((f) => /org|company|tenant|user/i.test(f)), tool.name).toEqual([]);

      for (const extra of [
        { org_id: victim.orgId },
        { orgId: victim.orgId },
        { company_id: victim.orgId },
        { user_id: victim.userId },
      ]) {
        const reply = await callTool(caller.accessToken, tool.name, { ...VALID_ARGS[tool.name], ...extra });
        const text = errorText(reply);
        expect(text, `${tool.name} ${Object.keys(extra)[0]}`).toContain("company always comes from the user's sign-in");
        expect(text).not.toContain(victim.orgId);
        expect(text).not.toContain(victim.userId);
      }
    }
    // Over 80 calls, each also reading the company's route: minutes, not seconds, far from Neon.
  }, 450_000);

  it("never reaches the other company's data, even through a valid call", async () => {
    const [caller, victim] = await Promise.all([signUpAndGetToken("Cyrus Caller"), signUpAndGetToken("Vera Victim")]);
    await seedTestCompany(victim.orgId);
    // The caller's company is empty; the victim's has a full year of sales.
    const answer = structured<{ rows: unknown[] }>(
      await callTool(caller.accessToken, "answer_business_question", { question: "monthly_revenue" }),
    );
    expect(answer.rows).toEqual([]);
  });
});
