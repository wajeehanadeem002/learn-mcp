import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { migrateTestDatabase } from "./database";
import { type SignedIn, signUpAndGetToken } from "./oauth";
import { callTool, structured } from "./support/mcp";
import { seedTestCompany } from "./support/seed";

beforeAll(migrateTestDatabase);

/** Puts `user` into `orgId` with `role`, the way an admin invite would end up. */
async function addMember(user: SignedIn, orgId: string, role: "admin" | "member"): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(crypto.randomUUID(), orgId, user.userId, role, new Date().toISOString())
    .run();
}

type Answer = { rows: Record<string, unknown>[] };
type Schema = { tables: { name: string; rowsInYourCompany: number }[] };
type Comparison = { flat: { rows: unknown[] }; normalized: { rows: unknown[] }; anomalies: string[] };

const sumRevenue = (rows: Record<string, unknown>[]) =>
  (rows.reduce((cents, r) => cents + Math.round(Number(r.revenue) * 100), 0) / 100).toFixed(2);

describe("sales data is private to each company", () => {
  it("shows a company its own sales and nothing from any other company", async () => {
    const [alice, bob] = await Promise.all([signUpAndGetToken("Alice Seeded"), signUpAndGetToken("Bob Empty")]);
    expect(alice.orgId).not.toBe(bob.orgId);
    await seedTestCompany(alice.orgId);

    // Alice's company has exactly one copy of the demo year: not the demo
    // company's rows as well, which would double every figure.
    const aliceRevenue = structured<Answer>(
      await callTool(alice.accessToken, "answer_business_question", { question: "monthly_revenue", year: 2025 }),
    );
    expect(aliceRevenue.rows).toHaveLength(12);
    expect(sumRevenue(aliceRevenue.rows)).toBe("45822.50");

    // Bob's company has no sales: every tool comes back empty, not with
    // Alice's or the demo company's data.
    for (const question of ["monthly_revenue", "best_customers", "top_products", "largest_orders", "price_changes"]) {
      const answer = structured<Answer>(await callTool(bob.accessToken, "answer_business_question", { question }));
      expect(answer.rows, question).toEqual([]);
    }
    const bobSchema = structured<Schema>(await callTool(bob.accessToken, "describe_schema", {}));
    expect(bobSchema.tables.every((t) => t.rowsInYourCompany === 0)).toBe(true);
    const bobCompare = structured<Comparison>(
      await callTool(bob.accessToken, "compare_designs", { comparison: "customer_cities" }),
    );
    expect(bobCompare.flat.rows).toEqual([]);
    expect(bobCompare.normalized.rows).toEqual([]);
    // Two sign-ups, a seed and nine tool calls, while every other test file
    // uses the same database: under that load it can pass 30 seconds, so it
    // gets the same 60 as the setup hooks (vitest.config.ts).
  }, 60_000);

  it("says plainly when a company has no sales yet", async () => {
    const carol = await signUpAndGetToken("Carol Empty");
    const reply = await callTool(carol.accessToken, "answer_business_question", { question: "monthly_revenue" });
    expect(reply.result?.isError).toBeFalsy();
    expect(reply.result?.content?.[0]?.text).toContain("no matching sales in this company");
  });

  it("reads the company in the token, even for someone who is also a member of a seeded company", async () => {
    const [owner, teammate] = await Promise.all([signUpAndGetToken("Olu Owner"), signUpAndGetToken("Tess Teammate")]);
    await seedTestCompany(owner.orgId);
    await addMember(teammate, owner.orgId, "member");

    // The teammate's token still names their own personal company, which has
    // no sales: the company comes from the token, never from a tool argument.
    const own = structured<Answer>(
      await callTool(teammate.accessToken, "answer_business_question", { question: "average_order_value" }),
    );
    expect(own.rows[0]?.orders).toBe(0);
  });
});

describe("list_company_members is for admins only", () => {
  it("gives a member a clear 403 error and reads nothing", async () => {
    const user = await signUpAndGetToken("Mona Member");
    // Demote them in their own company; the role is read again on the next call.
    await env.DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`)
      .bind(user.userId, user.orgId)
      .run();

    const reply = await callTool(user.accessToken, "list_company_members", {});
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

    const reply = await callTool(admin.accessToken, "list_company_members", {});
    expect(reply.result?.isError).toBeFalsy();
    const members = reply.result?.structuredContent?.members as { userId: string; role: string; email: string }[];
    expect(members.map((m) => m.userId).sort()).toEqual([admin.userId, teammate.userId].sort());
    expect(members.find((m) => m.userId === admin.userId)?.role).toBe("admin");
    expect(members.find((m) => m.userId === teammate.userId)?.role).toBe("member");
    expect(members.some((m) => m.userId === outsider.userId)).toBe(false);
  });
});
