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
  it("lists the sales tools and list_company_members, each with a title, output schema and the right hints", async () => {
    const tools = await listTools(accessToken);
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "answer_business_question",
        "compare_designs",
        "create_order",
        "describe_schema",
        "get_sales_summary",
        "list_company_members",
        "list_orders",
      ].sort(),
    );
    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.outputSchema, tool.name).toBeDefined();
      // Hosts decide on approval prompts from these hints. Every tool but
      // create_order only reads; create_order adds an order, so it isn't
      // read-only or idempotent, but it changes or removes nothing that exists.
      const writes = tool.name === "create_order";
      expect(tool.annotations, tool.name).toMatchObject({
        readOnlyHint: !writes,
        destructiveHint: false,
        idempotentHint: !writes,
        openWorldHint: false,
      });
    }
  });

  it("takes no SQL, company or user from the model, and refuses fields it doesn't name", async () => {
    for (const tool of await listTools(accessToken)) {
      const fields = Object.keys(tool.inputSchema?.properties ?? {});
      expect(fields.filter((f) => /sql|query|org|company|tenant|user/i.test(f)), tool.name).toEqual([]);
      if (tool.name !== "list_company_members") {
        expect(tool.inputSchema?.additionalProperties, tool.name).toBe(false);
      }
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
    // The Worker and this test share one copy of pg, so failing the next
    // connect() makes the tool see Neon as unreachable.
    const connect = vi
      .spyOn(Client.prototype, "connect")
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
