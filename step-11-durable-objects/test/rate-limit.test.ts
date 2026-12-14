/**
 * The write limit (step 11), through /mcp: every tool that changes something
 * is refused once the user has made 20 such calls in a minute, and no tool
 * that only reads is. How the window slides is tested on the object itself, in
 * test/user-state.test.ts.
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { userState } from "../src/state";
import { WRITE_LIMIT } from "../src/state/user-state";
import { migrateTestDatabase } from "./database";
import { type SignedIn, signUpAndGetToken } from "./oauth";
import { callTool, errorText, listTools, structured } from "./support/mcp";
import { withOwner } from "./support/owner";
import { seedTestCompany } from "./support/seed";

/** Every write tool, with arguments that WOULD change something for this admin. */
const WRITE_TOOLS: Record<string, Record<string, unknown>> = {
  create_order: { customer_id: 1, lines: [{ product_id: 1, quantity: 1 }] },
  add_to_draft: { lines: [{ product_id: 1, quantity: 9 }] },
  clear_draft: {},
  submit_draft: {},
  update_company_settings: { currency: "PKR" },
  update_company_playbook: { product_terms: "changed" },
  invite_member: { email: "new-person@example.com" },
  remove_member: { email: "someone@example.com" },
  add_policy_document: { document_id: "returns", text: "# Returns\n\n1. Returns are accepted for 30 days." },
};

let user: SignedIn;

beforeAll(async () => {
  await migrateTestDatabase();
  user = await signUpAndGetToken("Hammering Script");
  await seedTestCompany(user.orgId);
});
afterEach(() => vi.restoreAllMocks());

/** Sets how many write calls the user has made, all just now. */
const setUsed = (who: SignedIn, used: number) =>
  runInDurableObject(userState(who), (_instance, state) => {
    state.storage.sql.exec("DELETE FROM write_calls");
    for (let i = 0; i < used; i++) state.storage.sql.exec("INSERT INTO write_calls (called_at) VALUES (?)", Date.now());
  });

const ordersIn = (orgId: string) =>
  withOwner(async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0]!.n);

describe("the write limit on the tools", () => {
  it("knows every write tool: a new one must be added here, and check the limit", async () => {
    const writes = (await listTools(user.accessToken)).filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name);
    expect(writes.sort()).toEqual(Object.keys(WRITE_TOOLS).sort());
  });

  it("refuses every write tool over the limit, says when to try again, and changes nothing", async () => {
    await userState(user).updateDraft({ customerId: 1, lines: [{ productId: 1, quantity: 2 }] });
    const draft = await userState(user).getDraft();
    const orders = await ordersIn(user.orgId);

    for (const [tool, args] of Object.entries(WRITE_TOOLS)) {
      await setUsed(user, WRITE_LIMIT);
      const text = errorText(await callTool(user.accessToken, tool, args));
      expect(text, tool).toContain("Rate limit reached");
      expect(text, tool).toContain("changed nothing");
      const seconds = Number(/Wait (\d+) seconds, then make the same call again/.exec(text)?.[1]);
      expect(seconds, tool).toBeGreaterThan(0);
      expect(seconds, tool).toBeLessThanOrEqual(60);
    }

    expect(await userState(user).getDraft()).toEqual(draft); // not edited, cleared, submitted or locked
    expect(await ordersIn(user.orgId)).toBe(orders);
    const settings = structured<{ is_default: boolean }>(await callTool(user.accessToken, "get_company_settings", {}));
    expect(settings.is_default).toBe(true);
    const invited = await env.DB.prepare(`SELECT count(*) AS n FROM "invitation" WHERE "organizationId" = ?`).bind(user.orgId).first<{ n: number }>();
    expect(invited?.n).toBe(0);
  }, 120_000);

  it("still lets the user read, and reading never uses up a call", async () => {
    await setUsed(user, WRITE_LIMIT);
    structured(await callTool(user.accessToken, "view_draft", {}));
    await setUsed(user, WRITE_LIMIT - 1);
    structured(await callTool(user.accessToken, "view_draft", {}));
    structured(await callTool(user.accessToken, "list_company_members", {}));
    expect(await userState(user).takeWriteCall()).toEqual({ allowed: true });
  }, 60_000);

  it("lets exactly 20 of 25 simultaneous calls through", async () => {
    await setUsed(user, 0);
    const replies = await Promise.all(Array.from({ length: 25 }, () => callTool(user.accessToken, "clear_draft", {})));
    expect(replies.filter((r) => !r.result?.isError)).toHaveLength(WRITE_LIMIT);
    for (const r of replies.filter((r) => r.result?.isError)) expect(errorText(r)).toContain("Rate limit reached");
  }, 60_000);

  it("works again once the minute has passed", async () => {
    await setUsed(user, WRITE_LIMIT);
    errorText(await callTool(user.accessToken, "clear_draft", {}));
    await runInDurableObject(userState(user), (_instance, state) => {
      state.storage.sql.exec("UPDATE write_calls SET called_at = called_at - 60000");
    });
    structured(await callTool(user.accessToken, "clear_draft", {}));
  }, 60_000);

  it("doesn't touch anyone else's calls", async () => {
    const other = await signUpAndGetToken("Innocent Bystander");
    await setUsed(user, WRITE_LIMIT);
    structured(await callTool(other.accessToken, "clear_draft", {}));
  }, 60_000);

  it("refuses the write, with a way forward, when the count can't be checked", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(Object.getPrototypeOf(env.USER_STATE) as typeof env.USER_STATE, "getByName").mockImplementation(() => {
      throw new Error("internal: object storage reset");
    });
    const text = errorText(await callTool(user.accessToken, "update_company_settings", { currency: "PKR" }));
    expect(text).toContain("Nothing was changed. Try again in a moment");
    expect(text).not.toContain("internal");
    expect(errorLog).toHaveBeenCalled();
  }, 60_000);
});
