/**
 * The draft tools, called through /mcp like a client does: an order built over
 * several messages, and a submit that can never place it twice.
 *
 * One draft per user, so each test that needs its own draft signs up its own user.
 */
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { forTenant } from "../src/db/client";
import { submitDraftOrder } from "../src/sales/create-order";
import type { DraftView } from "../src/sales/draft-view";
import { userState } from "../src/state";
import { migrateTestDatabase } from "./database";
import { type SignedIn, signUpAndGetToken } from "./oauth";
import { callTool, errorText, structured } from "./support/mcp";
import { type TestDatabase, withOwner } from "./support/owner";
import { seedTestCompany, setTier } from "./support/seed";

type Submitted = { order_ref: string; ordered_on: string; customer: { id: number }; lines: { product_id: number; quantity: number; unit_price: string }[]; total: string; already_saved: boolean };

beforeAll(migrateTestDatabase);
afterEach(() => vi.restoreAllMocks());

async function newRep(name: string): Promise<SignedIn> {
  const user = await signUpAndGetToken(name);
  await seedTestCompany(user.orgId);
  return user;
}

const call = (user: SignedIn, tool: string, args: Record<string, unknown> = {}) => callTool(user.accessToken, tool, args);
const view = async (user: SignedIn) => structured<DraftView>(await call(user, "view_draft"));

const ordersIn = (orgId: string, database: TestDatabase = "shared") =>
  withOwner(async (db) => {
    const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId]);
    return rows[0]!.n;
  }, database);

const setPrice = (orgId: string, productId: number, price: string) =>
  withOwner((db) => db.query("UPDATE products SET list_price = $3 WHERE org_id = $1 AND product_id = $2", [orgId, productId, price]));

/** A second person in the same company, with a token for that company. */
async function colleagueOf(user: SignedIn, name: string): Promise<SignedIn> {
  const other = await signUpAndGetToken(name);
  await env.DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), user.orgId, other.userId, "member", new Date().toISOString())
    .run();
  return other;
}

describe("building a draft", () => {
  it("builds an order over several messages, then places it and clears the draft", async () => {
    const rep = await newRep("Rep Builds");
    const before = await ordersIn(rep.orgId);
    expect(await view(rep)).toMatchObject({ has_draft: false, lines: [], total: "0.00" });

    const first = structured<DraftView>(await call(rep, "add_to_draft", { customer_id: 1 }));
    expect(first).toMatchObject({ customer: { id: 1 }, still_needed: ["at least one product"] });

    await call(rep, "add_to_draft", { lines: [{ product_id: 2, quantity: 3 }, { product_id: 1, quantity: 1 }] });
    // "Make that 5", said twice, and "take the other one off".
    await call(rep, "add_to_draft", { lines: [{ product_id: 2, quantity: 5 }] });
    await call(rep, "add_to_draft", { lines: [{ product_id: 2, quantity: 5 }] });
    await call(rep, "add_to_draft", { lines: [{ product_id: 1, quantity: 0 }] });
    await setPrice(rep.orgId, 2, "10.10");

    const draft = await view(rep);
    expect(draft.lines).toEqual([{ product_id: 2, product: expect.any(String), quantity: 5, unit_price: "10.10", amount: "50.50" }]);
    expect(draft).toMatchObject({ total: "50.50", still_needed: [], submit_unfinished: false });
    expect(await ordersIn(rep.orgId)).toBe(before); // nothing is ordered yet

    const order = structured<Submitted>(await call(rep, "submit_draft"));
    expect(order).toMatchObject({ customer: { id: 1 }, lines: [{ product_id: 2, quantity: 5, unit_price: "10.10" }], total: "50.50", already_saved: false });
    expect(order.ordered_on).toBe(new Date().toISOString().slice(0, 10));
    expect(await ordersIn(rep.orgId)).toBe(before + 1);
    expect((await view(rep)).has_draft).toBe(false);

    // The next draft is a new order, not the old one again.
    await call(rep, "add_to_draft", { customer_id: 1, ordered_on: "2025-12-30", lines: [{ product_id: 2, quantity: 1 }] });
    const next = structured<Submitted>(await call(rep, "submit_draft"));
    expect(next).toMatchObject({ ordered_on: "2025-12-30", already_saved: false });
    expect(next.order_ref).not.toBe(order.order_ref);
  }, 120_000);

  it("refuses what create_order would refuse, and leaves the draft as it was", async () => {
    const rep = await newRep("Rep Mistakes");
    await call(rep, "add_to_draft", { customer_id: 1, lines: [{ product_id: 1, quantity: 2 }] });
    const before = await view(rep);

    for (const [args, message] of [
      [{}, "at least one of"],
      [{ customer_id: 424_242 }, "isn't in this company's records"],
      [{ customer_id: 2, lines: [{ product_id: 424_242, quantity: 1 }] }, "product_id 424242"],
      [{ lines: [{ product_id: 1, quantity: 1 }, { product_id: 1, quantity: 2 }] }, "more than one line"],
      [{ ordered_on: "2999-01-01" }, "in the future"],
      [{ lines: [{ product_id: 1, quantity: -1 }] }, "at least 0"],
      [{ lines: [{ product_id: 1, quantity: 10_001 }] }, "at most 10000"],
    ] as const) {
      expect(errorText(await call(rep, "add_to_draft", args)), JSON.stringify(args)).toContain(message);
    }
    expect(await view(rep)).toEqual(before);
  }, 120_000);

  it("clears the draft on request and places nothing", async () => {
    const rep = await newRep("Rep Clears");
    const before = await ordersIn(rep.orgId);
    await call(rep, "add_to_draft", { customer_id: 1, lines: [{ product_id: 1, quantity: 2 }] });
    expect(structured(await call(rep, "clear_draft"))).toEqual({ cleared: true, lines_removed: 1, order_may_exist: false });
    expect(structured(await call(rep, "clear_draft"))).toEqual({ cleared: false, lines_removed: 0, order_may_exist: false });
    expect(errorText(await call(rep, "submit_draft"))).toContain("no draft to submit");
    expect(await ordersIn(rep.orgId)).toBe(before);
  }, 60_000);
});

describe("submitting a draft that can't be placed", () => {
  it("names what is missing, places nothing, and lets the user go on editing", async () => {
    const rep = await newRep("Rep Incomplete");
    await call(rep, "add_to_draft", { lines: [{ product_id: 1, quantity: 2 }] });
    expect(errorText(await call(rep, "submit_draft"))).toContain("still needs a customer");
    const fixed = structured<DraftView>(await call(rep, "add_to_draft", { customer_id: 1 }));
    expect(fixed).toMatchObject({ still_needed: [], lines: [{ product_id: 1, quantity: 2 }] });
  }, 60_000);

  it("keeps the draft, unlocked, when a product has left the catalog since", async () => {
    const rep = await newRep("Rep Discontinued");
    const before = await ordersIn(rep.orgId);
    await withOwner((db) =>
      db.query("INSERT INTO products (org_id, product_id, name, category_id, list_price) VALUES ($1, 7777, 'Short Lived', 1, 5)", [rep.orgId]),
    );
    await call(rep, "add_to_draft", { customer_id: 1, lines: [{ product_id: 1, quantity: 1 }, { product_id: 7777, quantity: 1 }] });
    await withOwner((db) => db.query("DELETE FROM products WHERE org_id = $1 AND product_id = 7777", [rep.orgId]));

    expect(errorText(await call(rep, "submit_draft"))).toContain("product_id 7777");
    expect(await ordersIn(rep.orgId)).toBe(before);
    expect((await view(rep)).still_needed[0]).toContain("product_id 7777 taken off");

    await call(rep, "add_to_draft", { lines: [{ product_id: 7777, quantity: 0 }] });
    expect(structured<Submitted>(await call(rep, "submit_draft")).lines).toHaveLength(1);
  }, 90_000);
});

describe("one draft never becomes two orders", () => {
  it("returns the saved order when the Worker died after saving it and before clearing the draft", async () => {
    const rep = await newRep("Rep Crash");
    const before = await ordersIn(rep.orgId);
    await call(rep, "add_to_draft", { customer_id: 1, lines: [{ product_id: 2, quantity: 2 }] });

    // Exactly what submit_draft does, stopped after step 3.
    const draft = (await userState(rep).beginSubmit())!;
    const saved = await forTenant(
      { orgId: rep.orgId, database: "HYPERDRIVE" },
      (client) =>
        submitDraftOrder(client, rep.orgId, {
          draftId: draft.draftId, customerId: 1, orderedOn: "2025-12-31", lines: [{ product_id: 2, quantity: 2 }],
        }),
      { readOnly: false },
    );
    await setPrice(rep.orgId, 2, "999.00"); // the retry must report what was saved, not today's price

    const retry = structured<Submitted>(await call(rep, "submit_draft"));
    expect(retry).toEqual({ ...saved.order, already_saved: true });
    expect(await ordersIn(rep.orgId)).toBe(before + 1);
    expect((await view(rep)).has_draft).toBe(false);
  }, 60_000);

  it("keeps the draft locked when the reply to COMMIT is lost, and the retry finds the order", async () => {
    const rep = await newRep("Rep Lost Reply");
    const before = await ordersIn(rep.orgId);
    await call(rep, "add_to_draft", { customer_id: 1, lines: [{ product_id: 2, quantity: 2 }] });

    // Let Neon commit, then fail as if the connection dropped. The request's
    // first COMMIT is the tenant router's; the second is the order's.
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const real = Client.prototype.query as (this: Client, ...args: unknown[]) => Promise<unknown>;
    let commits = 0;
    const spy = vi.spyOn(Client.prototype, "query").mockImplementation(async function (this: Client, ...args: unknown[]) {
      const result = await real.apply(this, args);
      if (args[0] === "COMMIT" && ++commits === 2) throw new Error("Connection terminated unexpectedly");
      return result;
    } as never);
    const text = errorText(await call(rep, "submit_draft"));
    spy.mockRestore();
    expect(text).toContain("may or may not have been created");
    expect(text).toContain("Call submit_draft again");
    expect(text).not.toContain("terminated");
    expect(errorLog).toHaveBeenCalled();

    expect(await view(rep)).toMatchObject({ submit_unfinished: true, lines: [{ product_id: 2, quantity: 2 }] });
    expect(errorText(await call(rep, "add_to_draft", { lines: [{ product_id: 2, quantity: 9 }] }))).toContain("locked");

    expect(structured<Submitted>(await call(rep, "submit_draft")).already_saved).toBe(true);
    expect(await ordersIn(rep.orgId)).toBe(before + 1);
    expect((await view(rep)).has_draft).toBe(false);
  }, 90_000);

  it("keeps the draft when the save itself fails, and the retry places it once", async () => {
    const rep = await newRep("Rep Outage");
    const before = await ordersIn(rep.orgId);
    await call(rep, "add_to_draft", { customer_id: 1, lines: [{ product_id: 2, quantity: 2 }] });

    vi.spyOn(console, "error").mockImplementation(() => {});
    const real = Client.prototype.query as (this: Client, ...args: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(Client.prototype, "query").mockImplementation(async function (this: Client, ...args: unknown[]) {
      if (String(args[0]).includes("INSERT INTO order_items")) throw new Error("Connection terminated unexpectedly");
      return real.apply(this, args);
    } as never);
    expect(errorText(await call(rep, "submit_draft"))).toContain("The draft is kept");
    spy.mockRestore();
    expect(await ordersIn(rep.orgId)).toBe(before); // no header without its lines

    expect(structured<Submitted>(await call(rep, "submit_draft")).already_saved).toBe(false);
    expect(await ordersIn(rep.orgId)).toBe(before + 1);
  }, 90_000);

  it("places one order when the same draft is saved five times at the same moment", async () => {
    const rep = await newRep("Rep Double Click");
    const before = await ordersIn(rep.orgId);
    const order = { draftId: crypto.randomUUID(), customerId: 1, orderedOn: "2025-12-31", lines: [{ product_id: 2, quantity: 1 }] };
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        forTenant({ orgId: rep.orgId, database: "HYPERDRIVE" }, (client) => submitDraftOrder(client, rep.orgId, order), { readOnly: false }),
      ),
    );
    expect(results.filter((r) => !r.alreadySaved)).toHaveLength(1);
    expect(new Set(results.map((r) => r.order.order_ref)).size).toBe(1);
    expect(await ordersIn(rep.orgId)).toBe(before + 1);
  }, 60_000);

  it("places one order when submit_draft is called three times at the same moment", async () => {
    const rep = await newRep("Rep Triple Submit");
    const before = await ordersIn(rep.orgId);
    await call(rep, "add_to_draft", { customer_id: 1, lines: [{ product_id: 2, quantity: 1 }] });
    const replies = await Promise.all([1, 2, 3].map(() => call(rep, "submit_draft")));
    // A late one may find the draft already cleared, which is also right.
    const placed = replies.filter((r) => !r.result?.isError).map((r) => structured<Submitted>(r));
    expect(placed.filter((o) => !o.already_saved)).toHaveLength(1);
    expect(new Set(placed.map((o) => o.order_ref)).size).toBe(1);
    expect(await ordersIn(rep.orgId)).toBe(before + 1);
  }, 60_000);
});

describe("whose draft it is", () => {
  it("is never shown to, changed by or submitted by anyone else, in or out of the company", async () => {
    const [rep, stranger] = await Promise.all([newRep("Rep Private"), newRep("Rep Stranger")]);
    const colleague = await colleagueOf(rep, "Rep Colleague");
    await call(rep, "add_to_draft", { customer_id: 1, lines: [{ product_id: 1, quantity: 4 }] });

    // The colleague's own object in the rep's company: same company, another user.
    expect(await userState({ orgId: rep.orgId, userId: colleague.userId }).getDraft()).toBeNull();
    // The stranger, through the tools.
    expect((await view(stranger)).has_draft).toBe(false);
    expect(structured(await call(stranger, "clear_draft"))).toMatchObject({ cleared: false });
    expect(errorText(await call(stranger, "submit_draft"))).toContain("no draft to submit");

    expect(await view(rep)).toMatchObject({ lines: [{ product_id: 1, quantity: 4 }] });
  }, 90_000);

  it("is placed in a dedicated company's own database, and nothing in the shared one", async () => {
    const rep = await signUpAndGetToken("Rep Enterprise");
    await seedTestCompany(rep.orgId, "dedicated");
    await setTier(rep.orgId, "dedicated", "HYPERDRIVE_ENTERPRISE");
    const before = await ordersIn(rep.orgId, "dedicated");
    await call(rep, "add_to_draft", { customer_id: 1, lines: [{ product_id: 1, quantity: 1 }] });
    structured(await call(rep, "submit_draft"));
    expect(await ordersIn(rep.orgId, "dedicated")).toBe(before + 1);
    expect(await ordersIn(rep.orgId, "shared")).toBe(0);
  }, 60_000);
});
