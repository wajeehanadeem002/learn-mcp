import { exports } from "cloudflare:workers";
import { Client } from "pg";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { migrateTestDatabase } from "./database";
import { signUpAndGetToken } from "./oauth";
import { callTool, errorText, listTools } from "./support/mcp";
import { seedTestCompany } from "./support/seed";

// From step 04, /mcp needs a valid access token. Every test here acts as one
// signed-in user, whose company gets a copy of the demo sales data.
let accessToken = "";
beforeAll(async () => {
  await migrateTestDatabase();
  const user = await signUpAndGetToken("Sales Tester");
  accessToken = user.accessToken;
  await seedTestCompany(user.orgId);
});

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

type Answer = { question: string; year: number | null; rows: Record<string, unknown>[] };

// Twenty different requests, so a mixed-up response is easy to spot: two
// questions, each for 2024 (no sales) and 2025, five times over.
const REQUESTS = Array.from({ length: 20 }, (_, i) => ({
  question: i % 2 === 0 ? "monthly_revenue" : "average_order_value",
  year: i % 4 < 2 ? 2025 : 2024,
}));

describe("stateless /mcp", () => {
  it("answers 20 concurrent calls, each with its own question's answer", async () => {
    // Fire all 20 at once, so the requests overlap inside the same Worker, and
    // each opens its own Postgres connection.
    const replies = await Promise.all(REQUESTS.map((args, i) => callTool(accessToken, "answer_business_question", args, i + 1)));

    replies.forEach((reply, i) => {
      const asked = REQUESTS[i]!;
      expect(reply.error).toBeUndefined();
      expect(reply.result?.isError).toBeFalsy();
      expect(reply.id).toBe(i + 1);
      const answer = reply.result?.structuredContent as Answer;
      expect(answer.question).toBe(asked.question);
      expect(answer.year).toBe(asked.year);
      if (asked.question === "monthly_revenue") {
        expect(answer.rows).toHaveLength(asked.year === 2025 ? 12 : 0);
      } else {
        expect(answer.rows[0]?.orders).toBe(asked.year === 2025 ? 124 : 0);
      }
    });
  });

  it("builds a new McpServer for every request, never a shared one", async () => {
    // A shared server would still answer correctly today, so the test above
    // can't catch one. Once tools depend on the caller (step 4 on), a shared
    // server leaks one user's tools to the next. So count instances.
    createdServers.length = 0;

    await Promise.all(REQUESTS.map((_, i) => callTool(accessToken, "describe_schema", {}, i + 1)));

    expect(createdServers).toHaveLength(REQUESTS.length);
    expect(new Set(createdServers).size).toBe(REQUESTS.length);
  });

  it("returns 404 for paths other than /mcp", async () => {
    const response = await exports.default.fetch(new Request("http://localhost/"));
    expect(response.status).toBe(404);
  });
});

describe("what clients see in tools/list", () => {
  it("lists the sales and company tools, each with a title, output schema and the right hints", async () => {
    // Hosts decide on approval prompts from these hints.
    //   read     reads only
    //   add      adds something, changes nothing that exists, not idempotent (create_order)
    //   addSame  adds something, and a repeat never adds it twice (invite_member, submit_draft)
    //   replace  overwrites or removes (destructive), with the same result if repeated
    const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
    const add = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
    const addSame = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
    const replace = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
    const expected: Record<string, object> = {
      add_policy_document: replace,
      add_to_draft: replace,
      answer_business_question: read,
      clear_draft: replace,
      compare_designs: read,
      create_order: add,
      describe_schema: read,
      find_products: read,
      get_company_settings: read,
      get_sales_summary: read,
      invite_member: addSame,
      list_company_members: read,
      list_my_companies: read,
      list_orders: read,
      open_order_form: read,
      remove_member: replace,
      search_sales_policy: read,
      submit_draft: addSame,
      update_company_settings: replace,
      update_company_playbook: replace,
      view_draft: read,
    };
    const tools = await listTools(accessToken);
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(expected).sort());
    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.outputSchema, tool.name).toBeDefined();
      expect(tool.annotations, tool.name).toEqual(expected[tool.name]);
    }
  });

  it("takes no SQL, company or user from the model, and refuses fields it doesn't name", async () => {
    for (const tool of await listTools(accessToken)) {
      const fields = Object.keys(tool.inputSchema?.properties ?? {});
      expect(fields.filter((f) => /sql|query|org|company|tenant|user/i.test(f)), tool.name).toEqual([]);
      expect(tool.inputSchema?.additionalProperties, tool.name).toBe(false);
    }
  });

  it("tells the model when to use each sales tool", async () => {
    const byName = Object.fromEntries((await listTools(accessToken)).map((t) => [t.name, t.description ?? ""]));
    expect(byName.describe_schema).toContain("Use this when");
    expect(byName.answer_business_question).toContain("Use this whenever");
    expect(byName.compare_designs).toContain("Use this when");
    // The question menu is in the description, so the model can pick by name.
    expect(byName.answer_business_question).toContain("top_products");
    expect(byName.answer_business_question).toContain("never accepts SQL");
  });

  it("keeps the rules that hold on every call in the descriptions, for clients that never load a skill", async () => {
    const byName = Object.fromEntries((await listTools(accessToken)).map((t) => [t.name, t.description ?? ""]));
    // Units: every tool that returns money says what currency it is in.
    for (const tool of ["get_sales_summary", "list_orders", "answer_business_question", "open_order_form", "create_order", "add_to_draft", "view_draft", "submit_draft"]) {
      expect(byName[tool], tool).toContain("company's currency");
    }
    // Limits and safety rules a skill must not be the only place for.
    expect(byName.list_orders).toContain("never page through orders to add them yourself");
    expect(byName.get_sales_summary).toContain("never re-add or estimate them");
    expect(byName.create_order).toContain("check with list_orders before trying again");
    expect(byName.open_order_form).toContain("never call create_order again for the same order");
  });

  it("returns a short text summary next to the structured result", async () => {
    const reply = await callTool(accessToken, "answer_business_question", { question: "average_order_value", year: 2025 });
    const text = reply.result?.content?.[0]?.text ?? "";
    expect(text).toContain("average_order_value for 2025");
    expect(text).toContain("369.54");
    expect(text.length).toBeLessThan(300);
  });
});

describe("errors the model can act on", () => {
  it.each([
    ["answer_business_question", { question: "profit_margin" }, "question must be one of: monthly_revenue"],
    ["answer_business_question", { question: "monthly_revenue", sql: "SELECT * FROM customers" }, "never accepts SQL"],
    ["answer_business_question", { question: "monthly_revenue", year: 1999 }, "year must be 2000 or later"],
    ["answer_business_question", { question: "top_products", limit: 500 }, "limit can be at most 20"],
    ["compare_designs", { comparison: "everything" }, "comparison must be one of: customer_cities"],
    ["describe_schema", { org_id: "someone-else" }, "company always comes from the user's sign-in"],
  ])("rejects bad input to %s with a message that says how to fix it", async (tool, args, hint) => {
    expect(errorText(await callTool(accessToken, tool, args))).toContain(hint);
  });

  it("reports a database outage as retryable, without internal details", async () => {
    // The Worker and this test share one copy of pg. The request's first
    // connect() is the tenant router reading the company's route; let it
    // through, and fail the second, so the TOOL sees Neon as unreachable.
    // The promise form of connect() (pg also has a callback form, which TypeScript would pick).
    const realConnect = Client.prototype.connect as (this: Client) => Promise<Client>;
    const connect = vi
      .spyOn(Client.prototype, "connect")
      .mockImplementationOnce(function (this: Client) {
        return realConnect.call(this);
      })
      .mockRejectedValueOnce(new Error("connect ECONNREFUSED ep-secret-host.neon.tech:5432"));
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});

    const text = errorText(await callTool(accessToken, "answer_business_question", { question: "monthly_revenue" }));
    expect(text).toContain("temporarily unavailable");
    expect(text).toContain("Nothing was changed");
    expect(text).not.toContain("ECONNREFUSED"); // internal details stay out of the reply
    expect(text).not.toContain("neon.tech");
    expect(errorLog).toHaveBeenCalled(); // the real error is logged for us

    connect.mockRestore();
    errorLog.mockRestore();
  });
});
