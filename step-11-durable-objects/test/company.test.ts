import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { migrateTestDatabase } from "./database";
import { connectToCompany, type SignedIn, signUpAndGetToken } from "./oauth";
import { callTool, errorText, structured } from "./support/mcp";

/**
 * The company tools (step 7, instruction 5): list_my_companies, settings
 * cached in KV, and admin-only invitations and removals written through
 * Better Auth's adapter.
 */

beforeAll(migrateTestDatabase);

type Settings = {
  currency: string;
  fiscal_year_start_month: number;
  sales_threshold: string;
  is_default: boolean;
  updated_at: string | null;
};

async function addMember(user: SignedIn, orgId: string, role: "admin" | "member"): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(crypto.randomUUID(), orgId, user.userId, role, new Date().toISOString())
    .run();
}

async function verifyEmail(user: SignedIn): Promise<void> {
  // What `npm run user:verify-email` does, after the operator has checked who the person is.
  await env.DB.prepare(`UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`).bind(user.userId).run();
}

async function isMember(user: SignedIn, orgId: string): Promise<boolean> {
  const row = await env.DB.prepare(`SELECT 1 AS one FROM "member" WHERE "userId" = ? AND "organizationId" = ?`)
    .bind(user.userId, orgId)
    .first();
  return row !== null;
}

/** POSTs to a Better Auth endpoint with the user's browser session, as the /invitations page does. */
async function asBrowser(user: SignedIn, path: string, body: unknown): Promise<Response> {
  return user.withSession(`/api/auth${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  });
}

const settingsKey = (orgId: string) => `org:${orgId}:settings`;

describe("company settings", () => {
  it("start as the defaults, are cached in KV under the company's key, and any member can read them", async () => {
    const admin = await signUpAndGetToken("Sana Settings");
    const settings = structured<Settings>(await callTool(admin.accessToken, "get_company_settings", {}));
    expect(settings).toMatchObject({ currency: "USD", fiscal_year_start_month: 1, sales_threshold: "0.00", is_default: true });
    expect(await env.TENANT_CACHE.get(settingsKey(admin.orgId), "json")).toEqual(settings);
  });

  it("an admin's update is saved in Neon, clears the cache, and the next read shows it", async () => {
    const admin = await signUpAndGetToken("Umar Updater");
    await callTool(admin.accessToken, "get_company_settings", {}); // fills the cache with the defaults
    expect(await env.TENANT_CACHE.get(settingsKey(admin.orgId))).not.toBeNull();

    const reply = await callTool(admin.accessToken, "update_company_settings", {
      currency: "pkr",
      fiscal_year_start_month: 7,
      sales_threshold: 2500.5,
    });
    expect(structured<Settings>(reply)).toMatchObject({
      currency: "PKR",
      fiscal_year_start_month: 7,
      sales_threshold: "2500.50",
      is_default: false,
    });
    expect(reply.result?.content?.[0]?.text).toContain("July");
    // The stale copy is gone...
    expect(await env.TENANT_CACHE.get(settingsKey(admin.orgId))).toBeNull();

    // ...so the next read comes from Neon, and caches the new values.
    const after = structured<Settings>(await callTool(admin.accessToken, "get_company_settings", {}));
    expect(after).toMatchObject({ currency: "PKR", fiscal_year_start_month: 7, sales_threshold: "2500.50" });
    expect(await env.TENANT_CACHE.get(settingsKey(admin.orgId), "json")).toEqual(after);

    // A partial update keeps the other fields.
    const partial = structured<Settings>(await callTool(admin.accessToken, "update_company_settings", { sales_threshold: 100 }));
    expect(partial).toMatchObject({ currency: "PKR", fiscal_year_start_month: 7, sales_threshold: "100.00" });
  }, 60_000); // about 20 seconds normally, so the default 30 fails on a slow network

  it("one company's settings never show up for another", async () => {
    const [a, b] = await Promise.all([signUpAndGetToken("Ayla A"), signUpAndGetToken("Bilal B")]);
    await callTool(a.accessToken, "update_company_settings", { currency: "EUR" });
    const seenByB = structured<Settings>(await callTool(b.accessToken, "get_company_settings", {}));
    expect(seenByB).toMatchObject({ currency: "USD", is_default: true });
  });

  it("a member gets a 403 for an update, and nothing changes", async () => {
    const [admin, teammate] = await Promise.all([signUpAndGetToken("Adil Admin"), signUpAndGetToken("Mona Member")]);
    await addMember(teammate, admin.orgId, "member");
    const token = await connectToCompany(teammate, admin.orgId);

    // Members can read...
    expect(structured<Settings>(await callTool(token, "get_company_settings", {})).currency).toBe("USD");
    // ...but not change.
    const text = errorText(await callTool(token, "update_company_settings", { currency: "GBP" }));
    expect(text).toContain("403 Forbidden");
    expect(text).toContain("only company admins");
    expect(structured<Settings>(await callTool(admin.accessToken, "get_company_settings", {})).currency).toBe("USD");
  }, 60_000);

  it.each([
    [{}, "pass at least one of"],
    [{ currency: "dollars" }, "three-letter ISO 4217 code"],
    [{ fiscal_year_start_month: 13 }, "1 (January) to 12 (December)"],
    [{ sales_threshold: -1 }, "0 or more"],
    [{ sales_threshold: 1.234 }, "two decimal places"],
    [{ currency: "USD", org_id: "someone-else" }, "company always comes from the user's sign-in"],
  ])("update_company_settings rejects %j with a message that says how to fix it", async (args, hint) => {
    const admin = await signUpAndGetToken("Vali Validator");
    expect(errorText(await callTool(admin.accessToken, "update_company_settings", args))).toContain(hint);
  });
});

describe("list_my_companies", () => {
  it("lists only the user's own companies, marks this connection's, and says how to switch", async () => {
    const [user, other, stranger] = await Promise.all([
      signUpAndGetToken("Lina Lister"),
      signUpAndGetToken("Omid Other"),
      signUpAndGetToken("Sami Stranger"),
    ]);
    await addMember(user, other.orgId, "member");

    const reply = await callTool(user.accessToken, "list_my_companies", {});
    const { companies, how_to_switch } = structured<{
      companies: { name: string; role: string; current: boolean }[];
      how_to_switch: string;
    }>(reply);
    expect(companies).toEqual([
      { name: "Lina Lister's company", role: "admin", current: true },
      { name: "Omid Other's company", role: "member", current: false },
    ]);
    expect(JSON.stringify(reply)).not.toContain("Sami Stranger");
    expect(how_to_switch).toContain("disconnect");
    expect(reply.result?.content?.[0]?.text).toContain("connect again");
    void stranger;
  });
});

describe("invite_member and accepting on /invitations", () => {
  it("accepts only for a signed-in user whose VERIFIED email matches the invitation", async () => {
    const [admin, invitee, impostor] = await Promise.all([
      signUpAndGetToken("Iman Inviter"),
      signUpAndGetToken("Ivan Invitee"),
      signUpAndGetToken("Ida Impostor"),
    ]);

    const invite = structured<{ status: string; invitation_id: string; accept_url: string; role: string }>(
      await callTool(admin.accessToken, "invite_member", { email: invitee.email.toUpperCase() }),
    );
    expect(invite).toMatchObject({ status: "invited", role: "member", accept_url: "http://localhost/invitations" });

    // Inviting again returns the same invitation, not a second one.
    const again = structured<{ status: string; invitation_id: string }>(
      await callTool(admin.accessToken, "invite_member", { email: invitee.email }),
    );
    expect(again).toMatchObject({ status: "already_invited", invitation_id: invite.invitation_id });

    // The right person, but their email isn't verified yet: refused.
    const unverified = await asBrowser(invitee, "/organization/accept-invitation", { invitationId: invite.invitation_id });
    expect(unverified.status).toBe(403);
    expect(await isMember(invitee, admin.orgId)).toBe(false);

    // A verified account with a different email: refused, even with the invitation's ID.
    await verifyEmail(impostor);
    const wrongPerson = await asBrowser(impostor, "/organization/accept-invitation", { invitationId: invite.invitation_id });
    expect(wrongPerson.status).toBe(403);
    expect(await isMember(impostor, admin.orgId)).toBe(false);

    // Once the operator has verified the invitee's email: accepted, as a member.
    await verifyEmail(invitee);
    const accepted = await asBrowser(invitee, "/organization/accept-invitation", { invitationId: invite.invitation_id });
    expect(accepted.status).toBe(200);
    const row = await env.DB.prepare(`SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ?`)
      .bind(invitee.userId, admin.orgId)
      .first<{ role: string }>();
    expect(row?.role).toBe("member");

    // Inviting someone already in the company changes nothing.
    const already = structured<{ status: string }>(await callTool(admin.accessToken, "invite_member", { email: invitee.email }));
    expect(already.status).toBe("already_member");
  }, 60_000);

  it("serves the /invitations page with the same strict security headers as the sign-in pages", async () => {
    const user = await signUpAndGetToken("Paula Page");
    const page = await user.withSession("/invitations");
    expect(page.status).toBe(200);
    expect(page.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(await page.text()).toContain("Company invitations");
  });
});

describe("remove_member", () => {
  it("a removed member loses access on their next call, and their connections to the company are revoked", async () => {
    const [admin, teammate] = await Promise.all([signUpAndGetToken("Rana Remover"), signUpAndGetToken("Tariq Teammate")]);
    await addMember(teammate, admin.orgId, "member");
    const token = await connectToCompany(teammate, admin.orgId);
    expect((await callTool(token, "get_company_settings", {})).result?.isError).toBeFalsy();

    const reply = await callTool(admin.accessToken, "remove_member", { email: teammate.email });
    expect(structured<{ status: string; revoked_connections: number }>(reply)).toMatchObject({
      status: "removed",
      revoked_connections: 1,
    });

    // Same unexpired token, next call: refused before any tool runs.
    const next = await callTool(token, "get_company_settings", {});
    expect(next.error?.message).toContain("not a member");
    // No refresh token or consent left that could reconnect them to this company.
    const live = await env.DB.prepare(
      `SELECT count(*) AS n FROM "oauthRefreshToken" WHERE "userId" = ? AND "referenceId" = ? AND "revoked" IS NULL`,
    )
      .bind(teammate.userId, admin.orgId)
      .first<{ n: number }>();
    expect(live?.n).toBe(0);
    const consents = await env.DB.prepare(`SELECT count(*) AS n FROM "oauthConsent" WHERE "userId" = ? AND "referenceId" = ?`)
      .bind(teammate.userId, admin.orgId)
      .first<{ n: number }>();
    expect(consents?.n).toBe(0);

    // Their own company is untouched: their first token still works there.
    expect((await callTool(teammate.accessToken, "get_company_settings", {})).result?.isError).toBeFalsy();
  }, 90_000);

  it("refuses to remove the caller, or someone not in the company, and says the same for no account at all", async () => {
    const [admin, outsider] = await Promise.all([signUpAndGetToken("Saba Self"), signUpAndGetToken("Olu Outsider")]);
    expect(errorText(await callTool(admin.accessToken, "remove_member", { email: admin.email }))).toContain(
      "can't remove themselves",
    );
    const notMember = errorText(await callTool(admin.accessToken, "remove_member", { email: outsider.email }));
    const noAccount = errorText(await callTool(admin.accessToken, "remove_member", { email: "nobody-at-all@example.com" }));
    expect(notMember).toContain("No member of this company has that email");
    expect(noAccount).toBe(notMember);
    expect(await isMember(outsider, outsider.orgId)).toBe(true);
  });

  it("members get a 403 from invite_member and remove_member, and nothing changes", async () => {
    const [admin, teammate] = await Promise.all([signUpAndGetToken("Hana Head"), signUpAndGetToken("Musa Member")]);
    await addMember(teammate, admin.orgId, "member");
    const token = await connectToCompany(teammate, admin.orgId);

    const invite = errorText(await callTool(token, "invite_member", { email: "friend@example.com" }));
    expect(invite).toContain("403 Forbidden");
    const remove = errorText(await callTool(token, "remove_member", { email: admin.email }));
    expect(remove).toContain("403 Forbidden");
    expect(remove).not.toContain(admin.email);

    expect(await isMember(admin, admin.orgId)).toBe(true);
    const invitations = await env.DB.prepare(`SELECT count(*) AS n FROM "invitation" WHERE "organizationId" = ?`)
      .bind(admin.orgId)
      .first<{ n: number }>();
    expect(invitations?.n).toBe(0);
  }, 60_000);
});
