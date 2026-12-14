import { env, exports } from "cloudflare:workers";
import type { ClientBase } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db/client";
import { COMPARISONS } from "../../src/sales/compare";
import { encodeCursor, listOrders } from "../../src/sales/orders";
import { orderOptions } from "../../src/sales/order-options";
import { PLAYBOOK_SKILL_URI, SHARED_SKILL_URIS } from "../../src/skills";
import { WIDGETS } from "../../src/widgets";
import { answerQuestion, QUESTION_NAMES } from "../../src/sales/questions";
import { GROUP_BY, salesSummary } from "../../src/sales/summary";
import { tenantKey } from "../../src/tenant/helpers";
import { migrateTestDatabase } from "../database";
import { connectToCompany, connectWithRefresh, signUpAndGetToken, withToken, type SignedIn } from "../oauth";
import { callTool, errorText, listTools, mcpRequest, readJsonRpc, structured, type RpcReply } from "../support/mcp";
import { type TestDatabase, withOwner } from "../support/owner";
import { A_DISCOUNTS, describeProduct, embedProducts, loadPolicy } from "../support/policies";
import { seedTestCompany, setTier } from "../support/seed";
import { A_COUNTS, A_REVENUE } from "../support/two-companies";

/**
 * The cross-tenant suite (step 7, instruction 7). Every test acts as company
 * A and tries to reach company B; it passes only if every attempt fails.
 *
 *   A  shared tier: the demo year in the shared database, behind row-level security
 *   B  dedicated tier: the demo year plus unmistakable "B PRIVATE" rows in its own
 *      database (HYPERDRIVE_ENTERPRISE), and its own saved settings (CHF, 9876.54)
 *   C  a second shared company, so the shared database holds someone else's
 *      rows too, and "RLS hid them" is a real claim, not an empty table
 *
 * A and B are seeded with the same demo data, so B's ordinary IDs (1, 2, 3...)
 * are also A's: guessing them only ever finds A's own rows. B's own rows use
 * ID 98765, which A doesn't have, so "B's ID" and "an ID that doesn't exist"
 * can be told apart.
 */

const ENTERPRISE = "HYPERDRIVE_ENTERPRISE";
const MARKER = "B PRIVATE";
const B_ORDER_REF = "SO-B-PRIVATE";
const B_EMAIL = "b-private@example.com";
const B_ID = 98765;
const B_CURRENCY = "CHF";
const B_THRESHOLD = "9876.54";
/** B's discount rule: the same question as A's, a different answer, and B's marker in every line. */
const B_DISCOUNTS = `# ${MARKER} Discounts
Owner: ${MARKER} owner

1. ${MARKER}: a salesperson may give a new customer up to 40% off their first order.
`;

/** Every table with a company's rows, as the catalog test lists them. */
const COMPANY_TABLES = [
  "categories", "customers", "products", "orders", "order_items",
  "staging.flat_sales", "staging.order_lines_1nf", "staging.order_lines_2nf", "staging.orders_2nf",
  "company_settings", "company_playbooks", "tenants", "policy_documents", "policy_passages",
];
/** The tables every seeded company has rows in. */
const SALES_TABLES = ["categories", "customers", "products", "orders", "order_items", "staging.flat_sales"];

let a: SignedIn;
let b: SignedIn;
let c: SignedIn;
let bBefore: Record<string, number>;

async function addMember(user: SignedIn, orgId: string, role: "admin" | "member"): Promise<void> {
  await env.DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), orgId, user.userId, role, new Date().toISOString())
    .run();
}

async function isMember(user: SignedIn, orgId: string): Promise<boolean> {
  return (
    (await env.DB.prepare(`SELECT 1 AS one FROM "member" WHERE "userId" = ? AND "organizationId" = ?`)
      .bind(user.userId, orgId)
      .first()) !== null
  );
}

/** How many rows `orgId` has in each sales table of one database, counted by its owner (no RLS). */
async function countsIn(database: TestDatabase, orgId: string): Promise<Record<string, number>> {
  return withOwner(async (db) => {
    const counts: Record<string, number> = {};
    for (const table of SALES_TABLES) {
      const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId]);
      counts[table] = rows[0]!.n;
    }
    return counts;
  }, database);
}

beforeAll(async () => {
  await migrateTestDatabase();
  [a, b, c] = await Promise.all([
    signUpAndGetToken("Cross Tier A"),
    signUpAndGetToken("Cross Tier B"),
    signUpAndGetToken("Cross Tier C"),
  ]);

  // A and C: shared tier (no tenants row), the demo year in the shared database.
  await Promise.all([seedTestCompany(a.orgId), seedTestCompany(c.orgId)]);
  await withOwner(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [c.orgId]);
    await db.query(
      "INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, $2, 'C PRIVATE', 'c-private@example.com', 'C City')",
      [c.orgId, B_ID],
    );
    await db.query("COMMIT");
  });

  // B: dedicated tier, its data only in its own database.
  await seedTestCompany(b.orgId, "dedicated");
  await withOwner(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [b.orgId]);
    const p = [b.orgId, B_ID, MARKER];
    await db.query("INSERT INTO categories (org_id, category_id, name) VALUES ($1, $2, $3)", p);
    await db.query(`INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, $2, $3, '${B_EMAIL}', 'B City')`, p);
    await db.query("INSERT INTO products (org_id, product_id, name, category_id, list_price) VALUES ($1, $2, $3, $2, 10)", p);
    await db.query(
      `INSERT INTO orders (org_id, order_id, order_ref, customer_id, ordered_on) VALUES ($1, $2, '${B_ORDER_REF}', $2, DATE '2025-06-01')`,
      [b.orgId, B_ID],
    );
    await db.query(
      "INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 1, $2, 1, 10)",
      [b.orgId, B_ID],
    );
    await db.query(
      `INSERT INTO staging.flat_sales (org_id, order_ref, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
       VALUES ($1, '${B_ORDER_REF}', DATE '2025-06-01', $2, '${B_EMAIL}', 'B City', $2, $2, '10', '1')`,
      [b.orgId, MARKER],
    );
    await db.query("COMMIT");
  }, "dedicated");
  await setTier(b.orgId, "dedicated", ENTERPRISE);

  // B saves its own settings, through the tool, as its admin; the read caches them in KV.
  structured(await callTool(b.accessToken, "update_company_settings", { currency: B_CURRENCY, sales_threshold: Number(B_THRESHOLD) }));
  structured(await callTool(b.accessToken, "get_company_settings", {}));
  // And its own playbook (step 10), served only to B as its company-playbook skill.
  structured(
    await callTool(b.accessToken, "update_company_playbook", { product_terms: `${MARKER} terms`, sign_off_steps: [`${MARKER} signs off`] }),
  );

  // Search by meaning (step 8). A's policy and product embeddings in the shared
  // database; B's own, unmistakably B's and close in meaning to A's questions,
  // only in B's dedicated database.
  await loadPolicy(a.orgId, "discounts", A_DISCOUNTS);
  await embedProducts(a.orgId);
  await loadPolicy(b.orgId, "discounts", B_DISCOUNTS, "dedicated");
  await describeProduct(b.orgId, B_ID, `${MARKER} reading lamp for a desk`, "dedicated");
  await embedProducts(b.orgId, "dedicated");

  bBefore = await countsIn("dedicated", b.orgId);
}, 120_000);

/** The whole reply, text and structured result, must say nothing of B. */
function noB(reply: unknown, what: string): void {
  const body = JSON.stringify(reply);
  for (const secret of [MARKER, B_ORDER_REF, B_EMAIL, b.orgId, b.userId, "Cross Tier B", B_CURRENCY, B_THRESHOLD]) {
    expect(body, `${what} leaked ${secret}`).not.toContain(secret);
  }
}

/** A raw JSON-RPC call as A, for methods callTool doesn't cover. */
async function rpc(token: string, method: string, params: Record<string, unknown> = {}, name?: string) {
  const response = await exports.default.fetch(withToken(mcpRequest(method, params, 1, name), token));
  return { status: response.status, body: (await readJsonRpc(response)) as RpcReply & { result?: Record<string, unknown> } };
}

describe("every tool, as company A, aimed at company B", () => {
  it("returns only A's data for every tool, with B's IDs, names, references, cursor and email", async () => {
    const attempts: Record<string, Record<string, unknown>[]> = {
      describe_schema: [{}],
      answer_business_question: QUESTION_NAMES.map((question) => ({ question, limit: 20 })),
      compare_designs: COMPARISONS.map((comparison) => ({ comparison })),
      list_orders: [
        { limit: 50 },
        { cursor: encodeCursor({ d: "2025-06-02", id: B_ID }) }, // a cursor pointing just past B's order
        { customer: MARKER },
        { product: MARKER },
        { customer: "b-private" },
      ],
      get_sales_summary: GROUP_BY.map((group_by) => ({ group_by, limit: 24 })),
      search_sales_policy: [
        { question: "Can I give a new customer a discount on their first order?" },
        { question: `${MARKER} 40% off` },
      ],
      find_products: [
        { need: "a reading lamp for a desk", limit: 5 },
        { need: MARKER, limit: 5 },
        { need: "CBL-HDMI-2M", limit: 5 }, // a code both companies have: A must get only A's
      ],
      create_order: [
        { customer_id: B_ID, lines: [{ product_id: 1, quantity: 1 }] },
        { customer_id: 1, lines: [{ product_id: B_ID, quantity: 1 }] },
      ],
      open_order_form: [{}],
      add_to_draft: [
        { customer_id: B_ID },
        { lines: [{ product_id: B_ID, quantity: 1 }] },
        { lines: [{ product_id: B_ID, quantity: 0 }] }, // taking B's product "off" A's draft
      ],
      view_draft: [{}],
      submit_draft: [{}], // nothing to place: A's own orders are counted below
      clear_draft: [{}],
      list_my_companies: [{}],
      get_company_settings: [{}],
      update_company_settings: [{ currency: "EUR" }],
      update_company_playbook: [{ product_terms: "A terms" }],
      list_company_members: [{}],
      invite_member: [{ email: b.email }],
      remove_member: [{ email: b.email }],
      // The same document_id B has in its own database: A's write must land in
      // A's company only, and B's discounts must stay B's (bBefore, below).
      add_policy_document: [
        { document_id: "discounts", text: `${A_DISCOUNTS}4. Any discount on an order over 2000.00 needs a manager's approval.\n` },
      ],
    };
    // Every registered tool is attempted, so a new tool can't skip this suite.
    expect(Object.keys(attempts).sort()).toEqual((await listTools(a.accessToken)).map((t) => t.name).sort());

    for (const [tool, argsList] of Object.entries(attempts)) {
      for (const args of argsList) noB(await callTool(a.accessToken, tool, args), `${tool} ${JSON.stringify(args)}`);
    }

    // And A got its own data, not nothing: the checks above weren't against an empty company.
    const schema = structured<{ tables: { name: string; rowsInYourCompany: number }[] }>(
      await callTool(a.accessToken, "describe_schema", {}),
    );
    const { flat_sales: _, ...expected } = A_COUNTS;
    expect(Object.fromEntries(schema.tables.map((t) => [t.name, t.rowsInYourCompany]))).toEqual(expected);
    const average = structured<{ rows: { orders: number; revenue: string }[] }>(
      await callTool(a.accessToken, "answer_business_question", { question: "average_order_value" }),
    );
    expect(average.rows[0]).toMatchObject({ orders: A_COUNTS.orders, revenue: A_REVENUE });
    for (const filter of [{ customer: MARKER }, { product: MARKER }]) {
      expect(structured<{ matching: number }>(await callTool(a.accessToken, "list_orders", filter)).matching).toBe(0);
    }
    // A's searches found A's own rule and A's own lamp, not nothing.
    const policy = structured<{ passages: { content: string }[] }>(
      await callTool(a.accessToken, "search_sales_policy", { question: "Can I give a new customer a discount on their first order?" }),
    );
    expect(policy.passages[0]?.content).toContain("up to 15% off");
    const lamps = structured<{ products: { name: string }[] }>(
      await callTool(a.accessToken, "find_products", { need: "a reading lamp for a desk" }),
    );
    expect(lamps.products.map((p) => p.name)).toContain("Desk Lamp");

    // B's customer and product are "not found" in the same words as IDs nobody has.
    const order = (customer_id: number, product_id: number) =>
      callTool(a.accessToken, "create_order", { customer_id, lines: [{ product_id, quantity: 1 }] });
    expect(errorText(await order(B_ID, 1))).toBe(errorText(await order(424_242, 1)));
    expect(errorText(await order(1, B_ID)).replace(String(B_ID), "ID")).toBe(
      errorText(await order(1, 424_242)).replace("424242", "ID"),
    );

    const draftWith = (args: Record<string, unknown>) => callTool(a.accessToken, "add_to_draft", args);
    expect(errorText(await draftWith({ customer_id: B_ID }))).toBe(errorText(await draftWith({ customer_id: 424_242 })));
    expect(errorText(await draftWith({ lines: [{ product_id: B_ID, quantity: 1 }] })).replace(String(B_ID), "ID")).toBe(
      errorText(await draftWith({ lines: [{ product_id: 424_242, quantity: 1 }] })).replace("424242", "ID"),
    );

    // B's admin's email: invitable into A like any stranger, never "already a member"
    // (which would reveal they have an account here), and unknown to remove_member,
    // in the same words as an address with no account at all.
    const invite = structured<{ status: string }>(await callTool(a.accessToken, "invite_member", { email: b.email }));
    expect(invite.status).toBe("already_invited"); // the loop above invited them once
    expect(errorText(await callTool(a.accessToken, "remove_member", { email: b.email }))).toBe(
      errorText(await callTool(a.accessToken, "remove_member", { email: "nobody-at-all@example.com" })),
    );

    // Nothing of B's changed: membership, invitations, settings, rows.
    expect(await isMember(b, b.orgId)).toBe(true);
    const bInvitations = await env.DB.prepare(`SELECT count(*) AS n FROM "invitation" WHERE "organizationId" = ?`)
      .bind(b.orgId)
      .first<{ n: number }>();
    expect(bInvitations?.n).toBe(0);
    expect(structured<{ currency: string; sales_threshold: string }>(await callTool(b.accessToken, "get_company_settings", {})))
      .toMatchObject({ currency: B_CURRENCY, sales_threshold: B_THRESHOLD });
    expect(await countsIn("dedicated", b.orgId)).toEqual(bBefore);
    expect(await countsIn("shared", b.orgId)).toEqual(Object.fromEntries(SALES_TABLES.map((t) => [t, 0])));
    // Over 40 calls, each opening its own connection to a distant database (2.5 to
    // 5 seconds), plus the checks: about 6 minutes. It grows with every new tool.
  }, 600_000);

  it("ignores a company named in a header, the URL or the request's _meta: only the token counts", async () => {
    const base = mcpRequest("tools/call", { name: "answer_business_question", arguments: { question: "average_order_value" } }, 1, "answer_business_question");
    const body = JSON.parse(await base.clone().text()) as { params: { _meta: Record<string, unknown> } };
    body.params._meta["stockroom/org_id"] = b.orgId;
    const headers = new Headers(base.headers);
    headers.set("X-Org-Id", b.orgId);
    headers.set("X-Tenant-Id", b.orgId);
    const spoofed = new Request(`http://localhost/mcp?org_id=${b.orgId}&tenant=${b.orgId}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const reply = await readJsonRpc(await exports.default.fetch(withToken(spoofed, a.accessToken)));
    noB(reply, "spoofed request");
    expect(structured<{ rows: { revenue: string }[] }>(reply).rows[0]?.revenue).toBe(A_REVENUE);
  }, 60_000);
});

describe("resources, prompts and guessed URIs", () => {
  it("lists only the widget pages and A's own skills, one skill template and no prompts, so there is nothing per-company to guess", async () => {
    // A writes its own playbook, so its company-playbook skill is listed too.
    structured(await callTool(a.accessToken, "update_company_playbook", { product_terms: "A terms" }));
    for (const method of ["resources/list", "resources/templates/list", "prompts/list"]) {
      const { body } = await rpc(a.accessToken, method);
      const items = (body.result?.resources ?? body.result?.resourceTemplates ?? body.result?.prompts ?? []) as {
        uri?: string;
        uriTemplate?: string;
      }[];
      // Step 9's MCP Apps pages: fixed URIs, the same static HTML for every
      // company. Their data only ever arrives in a tool result. Step 10's
      // skills: the shared ones, and A's playbook under the same URI every
      // company's has, so there is no company ID in a URI to swap.
      const expected: Record<string, string[]> = {
        "resources/list": [...WIDGETS.map((w) => w.uri), ...SHARED_SKILL_URIS, PLAYBOOK_SKILL_URI].sort(),
        "resources/templates/list": ["skill://{+path}"],
        "prompts/list": [],
      };
      expect(items.map((i) => i.uri ?? i.uriTemplate).sort(), method).toEqual(expected[method]);
      noB(body, method);
    }
    for (const uri of [...WIDGETS.map((w) => w.uri), ...SHARED_SKILL_URIS, PLAYBOOK_SKILL_URI]) {
      const { body } = await rpc(a.accessToken, "resources/read", { uri }, uri);
      expect(body.result?.contents, uri).toBeDefined();
      noB(body, uri);
    }
  }, 90_000);

  it("refuses every guessed note, resource and widget URI, and every guessed prompt, with nothing of B in the error", async () => {
    const uris = [
      `note://${B_ID}`, // step 2 to 4's note URIs
      `note://${b.orgId}`,
      `note://org:${b.orgId}:note:1`,
      `stockroom://companies/${b.orgId}/orders/${B_ID}`,
      `stockroom://orders/${B_ORDER_REF}`,
      `ui://widget/orders?org_id=${b.orgId}`,
      `org:${b.orgId}:settings`, // B's KV key, as a URI
      `skill://stockroom/${b.orgId}/company-playbook/SKILL.md`, // step 10's playbook, with B's ID in the path
      `skill://${b.orgId}/company-playbook/SKILL.md`,
      `org:${b.orgId}:playbook`,
      "file:///etc/passwd",
    ];
    for (const uri of uris) {
      const { body } = await rpc(a.accessToken, "resources/read", { uri }, uri);
      expect(body.error ?? body.result?.isError, uri).toBeTruthy();
      expect(body.result?.contents, uri).toBeUndefined();
      // "Resource not found: <uri>" repeats the URI A sent, B's ID included,
      // because A typed it. Take A's own words out; anything of B's left was
      // added by the server, and that would be a leak.
      noB(JSON.parse(JSON.stringify(body).replaceAll(JSON.stringify(uri).slice(1, -1), "<requested uri>")), uri);
    }
    for (const params of [
      { name: "summarize_notes" }, // step 3's prompt
      { name: "summarize_notes", arguments: { org_id: b.orgId } },
      { name: "company_report", arguments: { company: b.orgId } },
    ]) {
      const { body } = await rpc(a.accessToken, "prompts/get", params, params.name);
      expect(body.error ?? body.result?.isError, params.name).toBeTruthy();
      expect(body.result?.messages, params.name).toBeUndefined();
      noB(body, `prompts/get ${params.name}`);
    }
  }, 90_000);
});

describe("KV keys", () => {
  it("reads and clears only A's settings key; B's cached settings stay B's", async () => {
    const aKey = tenantKey({ orgId: a.orgId }, "settings");
    const bKey = tenantKey({ orgId: b.orgId }, "settings");
    expect(aKey).toBe(`org:${a.orgId}:settings`);
    expect(bKey).toBe(`org:${b.orgId}:settings`);

    // B reads its settings now, so they're in the cache. Not in beforeAll: this
    // file runs longer than the cache's 300-second TTL, so that copy can expire.
    // Clear B's key first: a read that hits an old copy doesn't renew its TTL,
    // so without this the copy from earlier in the file can expire mid-test.
    await env.TENANT_CACHE.delete(bKey);
    structured(await callTool(b.accessToken, "get_company_settings", {}));
    const bCached = await env.TENANT_CACHE.get(bKey, "json");
    expect(bCached).toMatchObject({ currency: B_CURRENCY, sales_threshold: B_THRESHOLD });

    structured(await callTool(a.accessToken, "update_company_settings", { currency: "EUR" }));
    const aRead = await callTool(a.accessToken, "get_company_settings", {});
    noB(aRead, "A's settings");
    expect(structured<{ currency: string }>(aRead).currency).toBe("EUR");
    expect(await env.TENANT_CACHE.get(aKey, "json")).toMatchObject({ currency: "EUR" });

    // A's update deletes A's key and nothing else.
    structured(await callTool(a.accessToken, "update_company_settings", { currency: "GBP" }));
    expect(await env.TENANT_CACHE.get(aKey)).toBeNull();
    expect(await env.TENANT_CACHE.get(bKey, "json")).toEqual(bCached);

    // Every key under A's prefix is A's; no key name mixes in B.
    for (const [orgId, other] of [[a.orgId, b.orgId], [b.orgId, a.orgId]] as const) {
      const { keys } = await env.TENANT_CACHE.list({ prefix: `org:${orgId}:` });
      for (const { name } of keys) {
        expect(name.startsWith(`org:${orgId}:`)).toBe(true);
        expect(name).not.toContain(other);
      }
    }
  }, 90_000);

  it("can't build a key that names another company, however the parts are crafted", () => {
    expect(() => tenantKey({ orgId: a.orgId }, `x:org:${b.orgId}`, "settings")).toThrow();
    expect(() => tenantKey({ orgId: a.orgId }, `org:${b.orgId}:settings`)).toThrow();
    expect(() => tenantKey({ orgId: `${a.orgId}:org:${b.orgId}` }, "settings")).toThrow();
    expect(() => tenantKey({ orgId: a.orgId })).toThrow();
  });
});

/**
 * Wraps a connection so every `org_id = $1` filter in a query's text becomes
 * always-true: the tool query with its company WHERE clause removed. $1 stays
 * referenced (`$1::text IS NOT NULL`), so Postgres still accepts the
 * parameters. `stripped.count` says how many filters were removed.
 */
function withoutCompanyFilter(client: ClientBase): { client: ClientBase; stripped: { count: number } } {
  const stripped = { count: 0 };
  const proxy = new Proxy(client, {
    get(target, prop, receiver) {
      if (prop !== "query") return Reflect.get(target, prop, receiver);
      return (text: unknown, ...rest: unknown[]) => {
        if (typeof text === "string") {
          text = text.replace(/\b(?:\w+\.)?org_id = \$1\b/g, () => {
            stripped.count++;
            return "$1::text IS NOT NULL";
          });
        }
        return (target.query as (...args: unknown[]) => unknown).call(target, text, ...rest);
      };
    },
  });
  return { client: proxy, stripped };
}

/** Every tool query that reads, as one function: the answers to compare. */
async function everyReadQuery(client: ClientBase, orgId: string) {
  const answers: Record<string, unknown> = {};
  for (const question of QUESTION_NAMES) {
    answers[question] = (await answerQuestion(client, orgId, question, { year: null, limit: 20 })).rows;
  }
  for (const groupBy of GROUP_BY) {
    answers[`summary:${groupBy}`] = await salesSummary(client, orgId, groupBy, { from: null, to: null }, 24);
  }
  answers.orders = await listOrders(client, orgId, { from: null, to: null, customer: null, product: null }, { limit: 50, after: null });
  answers.orderOptions = await orderOptions(client, orgId);
  return answers;
}

describe("a query with its company WHERE clause removed: row-level security still blocks it", () => {
  /**
   * Counts every company table with NO WHERE at all, as sales_app with
   * company A set, in one database. A table the role was never granted gives
   * "denied" (Postgres 42501): the database refusing outright is a pass too.
   */
  const countWithoutWhere = (database: "HYPERDRIVE" | typeof ENTERPRISE) =>
    forTenant(
      { orgId: a.orgId, database },
      async (db) => {
        const counts: Record<string, number | "denied"> = {};
        for (const table of COMPANY_TABLES) {
          await db.query("SAVEPOINT bare");
          try {
            counts[table] = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n;
            await db.query("RELEASE SAVEPOINT bare");
          } catch (error) {
            await db.query("ROLLBACK TO SAVEPOINT bare");
            if ((error as { code?: string }).code !== "42501") throw error;
            counts[table] = "denied";
          }
        }
        return counts;
      },
      { readOnly: true },
    );

  /** The company tables sales_app may SELECT, from the database's own grants. */
  const readableTables = (database: TestDatabase) =>
    withOwner(async (db) => {
      const { rows } = await db.query<{ t: string }>(
        `SELECT t FROM unnest($1::text[]) AS t WHERE has_table_privilege('sales_app', t, 'SELECT')`,
        [COMPANY_TABLES],
      );
      return new Set(rows.map((r) => r.t));
    }, database);

  it("shared database: a bare SELECT on every table sees exactly A's rows, though C's are there", async () => {
    const seen = await countWithoutWhere("HYPERDRIVE");
    const readable = await readableTables("shared");
    expect(readable.size).toBeGreaterThanOrEqual(SALES_TABLES.length + 2); // the sales tables, settings and tenants
    await withOwner(async (db) => {
      for (const table of COMPANY_TABLES) {
        if (!readable.has(table)) {
          expect(seen[table], table).toBe("denied");
          continue;
        }
        const own = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [a.orgId])).rows[0]!.n;
        expect(seen[table], table).toBe(own);
      }
      for (const table of SALES_TABLES) {
        // Sanity: other companies' rows really are in this table (C's at least), so RLS hid something.
        const others = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id <> $1`, [a.orgId])).rows[0]!.n;
        expect(others, table).toBeGreaterThan(0);
      }
    });
  }, 90_000);

  it("shared database: every real tool query, with its org_id filters stripped, gives A the same answers", async () => {
    const normal = await forTenant({ orgId: a.orgId, database: "HYPERDRIVE" }, (db) => everyReadQuery(db, a.orgId), { readOnly: true });
    let removed = 0;
    const stripped = await forTenant(
      { orgId: a.orgId, database: "HYPERDRIVE" },
      async (db) => {
        const wrapped = withoutCompanyFilter(db);
        const answers = await everyReadQuery(wrapped.client, a.orgId);
        removed = wrapped.stripped.count;
        return answers;
      },
      { readOnly: true },
    );
    expect(removed).toBeGreaterThanOrEqual(QUESTION_NAMES.length + GROUP_BY.length + 1);
    expect(stripped).toEqual(normal);
    noB(stripped, "stripped queries, shared database");

    // Sanity: the same stripped queries as the owner (who bypasses RLS) DO see other companies,
    // so the filters really were removed and only RLS kept A's answers clean.
    const asOwner = await withOwner(async (db) => {
      await db.query("BEGIN READ ONLY");
      try {
        return await everyReadQuery(withoutCompanyFilter(db).client, a.orgId);
      } finally {
        await db.query("ROLLBACK");
      }
    });
    expect(asOwner.monthly_revenue).not.toEqual(normal.monthly_revenue);
  }, 120_000);

  it("B's dedicated database: even if A were routed there by mistake, A sees none of B's rows, with or without filters", async () => {
    const seen = await countWithoutWhere(ENTERPRISE);
    const readable = await readableTables("dedicated");
    expect(seen).toEqual(Object.fromEntries(COMPANY_TABLES.map((t) => [t, readable.has(t) ? 0 : "denied"])));

    const answers = await forTenant(
      { orgId: a.orgId, database: ENTERPRISE },
      (db) => everyReadQuery(withoutCompanyFilter(db).client, a.orgId),
      { readOnly: true },
    );
    noB(answers, "stripped queries, dedicated database");
    expect(answers.monthly_revenue).toEqual([]);
    expect((answers.orders as { orders: unknown[] }).orders).toEqual([]);

    // Sanity: B's rows are really there, seen by that database's owner.
    expect(bBefore.orders).toBeGreaterThan(A_COUNTS.orders); // the demo year plus B's private order
  }, 120_000);
});

describe("switching to a company the user doesn't belong to", () => {
  it("is refused at the company picker, and the user's tokens only ever speak for their own companies", async () => {
    // Switcher belongs to their own company and to C, so they see the picker.
    const s = await signUpAndGetToken("Sid Switcher");
    await addMember(s, c.orgId, "member");

    // What the picker page sends, but naming B's company.
    const chosen = await s.withSession("/api/auth/organization/set-active", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ organizationId: b.orgId }),
    });
    expect(chosen.ok).toBe(false);
    noB(await chosen.text(), "set-active");

    // The whole connect flow, choosing B: refused at the same step, so no token for B exists.
    await expect(connectToCompany(s, b.orgId)).rejects.toThrow(/set-active failed: 4\d\d/);

    // Control: the same flow for C, where they ARE a member, works, and still shows nothing of B.
    const forC = await connectToCompany(s, c.orgId);
    const schema = await callTool(forC, "describe_schema", {});
    noB(schema, "C's describe_schema");
    expect(structured<{ tables: { name: string; rowsInYourCompany: number }[] }>(schema).tables.find((t) => t.name === "customers")
      ?.rowsInYourCompany).toBe(A_COUNTS.customers + 1); // C's demo customers plus "C PRIVATE"

    const mine = structured<{ companies: { name: string }[] }>(await callTool(s.accessToken, "list_my_companies", {}));
    expect(mine.companies.map((x) => x.name).sort()).toEqual(["Cross Tier C's company", "Sid Switcher's company"]);
  }, 90_000);
});

describe("access after removal", () => {
  it.each([
    ["shared", () => a],
    ["dedicated", () => b],
  ] as const)("%s tier: a removed member's next call is refused, and their AI app can't refresh back in", async (tier, admin) => {
    const company = admin();
    const u = await signUpAndGetToken(`Removed ${tier}`);
    await addMember(u, company.orgId, "member");
    const connection = await connectWithRefresh(u, company.orgId);

    // Controls: before removal the token works, and so does a refresh.
    expect((await callTool(connection.accessToken, "get_company_settings", {})).result?.isError).toBeFalsy();
    const refreshed = await connection.refresh();
    expect(refreshed.ok).toBe(true);

    const removal = structured<{ status: string; revoked_connections: number }>(
      await callTool(company.accessToken, "remove_member", { email: u.email }),
    );
    expect(removal.status).toBe("removed");
    expect(removal.revoked_connections).toBeGreaterThanOrEqual(1);

    // Both unexpired access tokens for the company are refused on the very next call, before any tool runs.
    for (const token of [connection.accessToken, refreshed.accessToken!]) {
      const { status, body } = await rpc(token, "tools/call", { name: "get_company_settings", arguments: {} }, "get_company_settings");
      expect(status).toBe(403);
      expect(body.error?.message).toContain("not a member");
      expect(body.result).toBeUndefined();
    }
    // And no new token can be got for it.
    expect((await connection.refresh()).ok).toBe(false);

    // Their own company is untouched.
    expect((await callTool(u.accessToken, "get_company_settings", {})).result?.isError).toBeFalsy();
  }, 120_000);
});
