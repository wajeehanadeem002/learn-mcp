import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { externalReferences } from "../widgets/names.ts";
import { ORDER_FORM, ORDERS_TABLE, PAYLOAD_BUDGET, SALES_CHART, WIDGETS } from "../src/widgets";
import { migrateTestDatabase } from "./database";
import { signUpAndGetToken, withToken } from "./oauth";
import { callTool, listTools, mcpRequest, readJsonRpc, structured, type RpcReply } from "./support/mcp";
import { seedTestCompany } from "./support/seed";

/**
 * MCP Apps (step 9): the screens are ui:// resources, three tools point to
 * them, and each of those tools still answers in text for clients that show
 * no screens. Everything here is standard MCP Apps, checked over /mcp the way
 * Claude or ChatGPT would ask.
 */
let token = "";
beforeAll(async () => {
  await migrateTestDatabase();
  const user = await signUpAndGetToken("Wendy Widgets");
  token = user.accessToken;
  await seedTestCompany(user.orgId);
});

type ResourceReply = RpcReply & {
  result?: {
    resources?: { uri: string; name: string }[];
    contents?: { uri: string; mimeType?: string; text?: string; _meta?: { ui?: { csp?: Record<string, string[]> } } }[];
  };
};

/** A raw JSON-RPC call. `name` is the Mcp-Name header the 2026-07-28 spec requires for resources/read (the uri). */
async function rpc(method: string, params: Record<string, unknown> = {}, name?: string): Promise<ResourceReply> {
  const response = await exports.default.fetch(withToken(mcpRequest(method, params, 1, name), token));
  return (await readJsonRpc(response)) as ResourceReply;
}

/** A name as a literal piece of a regular expression. */
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The tool's MCP Apps link, as tools/list shows it to a host. */
type ToolWithMeta = { name: string; _meta?: { ui?: { resourceUri?: string } } };

describe("the ui:// resources", () => {
  it("lists one resource per screen", async () => {
    const listed = (await rpc("resources/list")).result?.resources?.map((r) => r.uri) ?? [];
    for (const widget of WIDGETS) expect(listed, widget.uri).toContain(widget.uri);
  });

  it.each(WIDGETS.map((w) => [w.uri]))("serves %s as a self-contained MCP App page", async (uri) => {
    const reply = await rpc("resources/read", { uri }, uri);
    expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
    const content = reply.result?.contents?.[0];
    // The MCP Apps mime type is what tells a host to render the page, not show its source.
    expect(content?.mimeType).toBe(RESOURCE_MIME_TYPE);
    expect(content?.text).toMatch(/^<!doctype html>/i);
    // Every script and style inlined: the host's sandbox would block anything fetched.
    expect(externalReferences(content?.text ?? "")).toEqual([]);
    // No outside origins declared, so the host keeps its block-all policy.
    expect(content?._meta?.ui?.csp).toEqual({});
  });

  // Hosts cache a widget by URI, so the URI carries a hash of the page: a
  // changed widget gets a new URI and the host fetches it afresh.
  it.each(WIDGETS.map((w) => [w.uri, w.file]))("names %s after a hash of the page it serves", async (uri, file) => {
    const hash = new RegExp(`^ui://stockroom/${escape(file)}-([0-9a-f]{10})\\.html$`).exec(uri)?.[1];
    expect(hash, uri).toBeDefined();
    const text = (await rpc("resources/read", { uri }, uri)).result?.contents?.[0]?.text ?? "";
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(hex.slice(0, 10)).toBe(hash);
  });

  it("no longer serves the old URIs without a hash", async () => {
    for (const widget of WIDGETS) {
      const old = `ui://stockroom/${widget.file}.html`;
      const reply = await rpc("resources/read", { uri: old }, old);
      expect(reply.result?.contents?.[0]?.text, old).toBeUndefined();
    }
  });
});

describe("the tools that show a screen", () => {
  it("point to their screen with _meta.ui.resourceUri, and only to screens the server serves", async () => {
    const tools = (await listTools(token)) as unknown as ToolWithMeta[];
    const linked = Object.fromEntries(tools.filter((t) => t._meta?.ui?.resourceUri).map((t) => [t.name, t._meta!.ui!.resourceUri]));
    expect(linked).toEqual({
      list_orders: ORDERS_TABLE.uri,
      get_sales_summary: SALES_CHART.uri,
      open_order_form: ORDER_FORM.uri,
    });
  });

  // The model picks a screen from the descriptions alone, so each one names
  // its screen and points to the tool to use instead. A rewrite that drops a
  // cue fails here rather than in a chat.
  it("say which screen they show and which tool to use instead", async () => {
    const tools = (await listTools(token)) as unknown as { name: string; description?: string }[];
    const description = (name: string) => tools.find((t) => t.name === name)?.description ?? "";
    const cues: Record<string, string[]> = {
      list_orders: ["orders table", "get_sales_summary", "open_order_form"],
      get_sales_summary: ["bar chart", "list_orders", "answer_business_question"],
      open_order_form: ["order form", "create_order", "list_orders"],
      create_order: ["open_order_form"],
      answer_business_question: ["no chart", "get_sales_summary"],
    };
    for (const [tool, words] of Object.entries(cues)) {
      for (const word of words) expect(description(tool), `${tool} mentions ${word}`).toContain(word);
    }
  });

  it("still answer in text, for clients that show no screens", async () => {
    for (const [tool, args] of [
      ["list_orders", { limit: 5 }],
      ["get_sales_summary", { group_by: "month" }],
      ["open_order_form", {}],
    ] as const) {
      const reply = await callTool(token, tool, args);
      expect(reply.result?.isError, tool).toBeFalsy();
      expect(reply.result?.content?.[0]?.text?.length ?? 0, tool).toBeGreaterThan(40);
      expect(reply.result?.structuredContent, tool).toBeDefined();
    }
  });
});

describe("payload size", () => {
  it("keeps every widget tool's result, at its largest page, far under the host's limit", async () => {
    for (const [tool, args] of [
      ["list_orders", { limit: 50 }],
      ["get_sales_summary", { group_by: "customer", limit: 24 }],
      ["open_order_form", {}],
    ] as const) {
      const size = JSON.stringify((await callTool(token, tool, args)).result).length;
      expect(size, tool).toBeLessThan(PAYLOAD_BUDGET);
    }
  });

  it("rejects a page bigger than the cap, so a result can't outgrow the budget", async () => {
    const reply = await callTool(token, "list_orders", { limit: 51 });
    expect(reply.result?.isError).toBe(true);
  });
});

describe("open_order_form and the form's create_order call", () => {
  type Options = {
    customers: { id: number; name: string }[];
    products: { id: number; name: string; list_price: string }[];
  };

  it("puts every customer_id and product_id in the text, next to its name", async () => {
    const reply = await callTool(token, "open_order_form", {});
    const text = reply.result?.content?.[0]?.text ?? "";
    const options = structured<Options>(reply);
    for (const c of options.customers) expect(text).toMatch(new RegExp(`- ${escape(c.name)}, .*\\(customer_id ${c.id}\\)`));
    for (const p of options.products) expect(text).toContain(`(product_id ${p.id}), list price ${p.list_price}`);
  });

  it("gives ids that create_order accepts, the way the form sends them", async () => {
    const options = structured<Options>(await callTool(token, "open_order_form", {}));
    const customer = options.customers[0]!;
    const product = options.products[0]!;
    // Exactly what OrderForm.tsx sends: customer_id and lines, nothing else.
    const created = structured<{ customer: { id: number }; total: string }>(
      await callTool(token, "create_order", { customer_id: customer.id, lines: [{ product_id: product.id, quantity: 2 }] }),
    );
    expect(created.customer.id).toBe(customer.id);
    // The server prices the order from the catalog, not from the form.
    expect(Number(created.total)).toBeCloseTo(Number(product.list_price) * 2, 2);
  });
});
