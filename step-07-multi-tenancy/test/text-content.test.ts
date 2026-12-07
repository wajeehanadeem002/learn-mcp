import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { QUESTION_NAMES } from "../src/sales/questions";
import { migrateTestDatabase } from "./database";
import { signUpAndGetToken } from "./oauth";
import { callTool, structured, type RpcReply } from "./support/mcp";
import { seedTestCompany } from "./support/seed";

/**
 * Some clients (Claude chat, for one) show the model only a tool's text
 * content, not its structuredContent. So anything a follow-up call needs (an
 * id, a cursor, an offset) must be in the text too. These tests read nothing
 * but the text, the way such a model does.
 */
let token = "";
beforeAll(async () => {
  await migrateTestDatabase();
  const user = await signUpAndGetToken("Text Reader");
  token = user.accessToken;
  await seedTestCompany(user.orgId);
});

const textOf = (reply: RpcReply) => reply.result?.content?.[0]?.text ?? "";

/** Every `name N` id in the text, such as all the product_id values. */
const idsIn = (text: string, name: string) => [...text.matchAll(new RegExp(`${name}:? (\\d+)`, "g"))].map((m) => Number(m[1]));

type Summary = { rows: { label: string; id: number | null }[] };
type Answer = { columns: string[]; rows: Record<string, unknown>[] };

describe("the text content carries every value a follow-up call needs", () => {
  it("get_sales_summary puts each product's and customer's id next to its name", async () => {
    for (const group_by of ["product", "customer"] as const) {
      const reply = await callTool(token, "get_sales_summary", { group_by, limit: 24 });
      const text = textOf(reply);
      for (const row of structured<Summary>(reply).rows) {
        expect(text, `${group_by} ${row.label}`).toContain(`- ${row.label} (${group_by}_id ${row.id}):`);
      }
    }
  });

  it.each(QUESTION_NAMES)("answer_business_question %s shows every row and every id it returns", async (question) => {
    for (const year of [undefined, 2024]) {
      const reply = await callTool(token, "answer_business_question", { question, limit: 20, ...(year ? { year } : {}) });
      const text = textOf(reply);
      const { columns, rows } = structured<Answer>(reply);
      expect(text.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(rows.length);
      for (const name of ["product_id", "customer_id"].filter((c) => columns.includes(c))) {
        expect(idsIn(text, name), name).toEqual(rows.map((r) => r[name]));
      }
    }
  });

  it("answer_business_question products_never_sold gives the ids of products no summary lists", async () => {
    // A product nobody has bought appears in no sales summary, so this is
    // where its id comes from: 2024 had no sales, so all 13 are listed.
    const neverSold = textOf(await callTool(token, "answer_business_question", { question: "products_never_sold", year: 2024 }));
    expect(new Set(idsIn(neverSold, "product_id")).size).toBe(13);
  });

  it("the company tools: every value a follow-up needs is in the text (emails, settings, the accept link)", async () => {
    const [admin, teammate] = await Promise.all([signUpAndGetToken("Text Admin"), signUpAndGetToken("Text Teammate")]);
    await env.DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`)
      .bind(crypto.randomUUID(), admin.orgId, teammate.userId, "member", new Date().toISOString())
      .run();

    // list_my_companies: each company's name and role, which one is current, and how to switch.
    const companies = textOf(await callTool(teammate.accessToken, "list_my_companies", {}));
    expect(companies).toContain("Text Teammate's company (admin), this connection");
    expect(companies).toContain("Text Admin's company (member)");
    expect(companies).toContain("disconnect");

    // list_company_members: the emails remove_member takes.
    const members = textOf(await callTool(admin.accessToken, "list_company_members", {}));
    expect(members).toContain(`<${admin.email}>`);
    expect(members).toContain(`<${teammate.email}>`);

    // Settings: every value, in the form update_company_settings takes it.
    const updated = textOf(
      await callTool(admin.accessToken, "update_company_settings", { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 2500 }),
    );
    for (const text of [updated, textOf(await callTool(admin.accessToken, "get_company_settings", {}))]) {
      expect(text).toContain("currency PKR");
      expect(text).toContain("fiscal_year_start_month 7");
      expect(text).toContain("threshold 2500.00");
    }

    // invite_member: the email, role, expiry and the link to send.
    const invited = textOf(await callTool(admin.accessToken, "invite_member", { email: "text-invitee@example.com", role: "admin" }));
    expect(invited).toContain("text-invitee@example.com as admin");
    expect(invited).toContain("http://localhost/invitations");
    expect(invited).toMatch(/valid until \d{4}-\d{2}-\d{2}/);

    // remove_member: who was removed, read back from list_company_members' text.
    const email = /<([^>]+)>, member/.exec(members)?.[1];
    expect(email).toBe(teammate.email);
    expect(textOf(await callTool(admin.accessToken, "remove_member", { email }))).toContain(`Removed ${teammate.email}`);
  }, 90_000);

  it("creates an order from ids read out of the text alone, and its reply names the ids it used", async () => {
    const products = textOf(await callTool(token, "get_sales_summary", { group_by: "product", limit: 2 }));
    const customers = textOf(await callTool(token, "get_sales_summary", { group_by: "customer", limit: 1 }));
    const [first, second] = idsIn(products, "product_id");
    const [customer] = idsIn(customers, "customer_id");
    expect([first, second, customer].every(Number.isInteger)).toBe(true);

    const reply = await callTool(token, "create_order", {
      customer_id: customer,
      ordered_on: "2025-12-31",
      lines: [
        { product_id: first, quantity: 3 },
        { product_id: second, quantity: 1 },
      ],
    });
    expect(reply.result?.isError).toBeFalsy();
    const text = textOf(reply);
    expect(text).toMatch(/^Created order SO-2025-\d{4} /);
    expect(idsIn(text, "customer_id")).toEqual([customer]);
    expect(idsIn(text, "product_id")).toEqual([first, second]);
  });
});
