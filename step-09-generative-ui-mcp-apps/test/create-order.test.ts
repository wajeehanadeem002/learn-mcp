import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db/client";
import { createOrder } from "../src/sales/create-order";
import { migrateTestDatabase } from "./database";
import { signUpAndGetToken } from "./oauth";
import { callTool, errorText, structured } from "./support/mcp";
import { withOwner } from "./support/owner";
import { seedTestCompany } from "./support/seed";

/**
 * create_order against a company seeded with the demo year (124 orders,
 * SO-2025-0001 to SO-2025-0124). The tests in this file run in order, and the
 * first one relies on being the first order this company adds.
 */
let token = "";
let orgId = "";
let otherOrgId = "";
let customers: Record<string, number> = {};
let products: Record<string, number> = {};

type Created = {
  order_ref: string;
  ordered_on: string;
  customer: { id: number; name: string };
  lines: { line_no: number; product_id: number; product: string; quantity: number; unit_price: string; amount: string }[];
  total: string;
};
type SummaryRow = { label: string; id: number | null };

/** A product_id that exists only in another company. */
const OTHER_COMPANYS_PRODUCT = 5000;

beforeAll(async () => {
  await migrateTestDatabase();
  const [user, other] = await Promise.all([signUpAndGetToken("Order Maker"), signUpAndGetToken("Other Company")]);
  token = user.accessToken;
  orgId = user.orgId;
  otherOrgId = other.orgId;
  await Promise.all([seedTestCompany(orgId), seedTestCompany(otherOrgId)]);
  await withOwner((client) =>
    client.query(
      `INSERT INTO products (org_id, product_id, name, category_id, list_price)
       VALUES ($1, $2, 'Secret Prototype', 1, 999.00)`,
      [otherOrgId, OTHER_COMPANYS_PRODUCT],
    ),
  );

  // The ids the model would look up first, with get_sales_summary.
  const ids = async (group_by: string) => {
    const s = structured<{ rows: SummaryRow[] }>(await callTool(token, "get_sales_summary", { group_by, limit: 24 }));
    return Object.fromEntries(s.rows.map((r) => [r.label, r.id!]));
  };
  customers = await ids("customer");
  products = await ids("product");
});

const create = (args: Record<string, unknown>) => callTool(token, "create_order", args);

const orderCount = () =>
  withOwner(async (client) => {
    const { rows } = await client.query<{ orders: number; lines: number }>(
      `SELECT (SELECT count(*)::int FROM orders WHERE org_id = $1) AS orders,
              (SELECT count(*)::int FROM order_items WHERE org_id = $1) AS lines`,
      [orgId],
    );
    return rows[0]!;
  });

const listPrice = (productId: number) =>
  withOwner(async (client) => {
    const { rows } = await client.query<{ p: string }>(
      "SELECT list_price::text AS p FROM products WHERE org_id = $1 AND product_id = $2",
      [orgId, productId],
    );
    return rows[0]!.p;
  });

describe("create_order", () => {
  it("creates the order and its lines, priced at today's list price, with the next reference", async () => {
    const lamp = products["Desk Lamp"]!;
    const chair = products["Office Chair"]!;
    const reply = await create({
      customer_id: customers["Blue Harbor Cafe"],
      ordered_on: "2025-12-31",
      lines: [
        { product_id: lamp, quantity: 2 },
        { product_id: chair, quantity: 1 },
      ],
    });
    const order = structured<Created>(reply);

    expect(order.order_ref).toBe("SO-2025-0125");
    expect(order.customer.name).toBe("Blue Harbor Cafe");
    const chairPrice = await listPrice(chair);
    expect(order.lines).toEqual([
      { line_no: 1, product_id: lamp, product: "Desk Lamp", quantity: 2, unit_price: "26.50", amount: "53.00" },
      { line_no: 2, product_id: chair, product: "Office Chair", quantity: 1, unit_price: chairPrice, amount: chairPrice },
    ]);
    expect(order.total).toBe((53 + Number(chairPrice)).toFixed(2));
    expect(reply.result?.content?.[0]?.text).toContain("Created order SO-2025-0125 for Blue Harbor Cafe");

    // It's in the database, in this company, and list_orders sees it.
    const page = structured<{ orders: { order_ref: string }[] }>(
      await callTool(token, "list_orders", { from: "2025-12-31", to: "2025-12-31" }),
    );
    expect(page.orders.map((o) => o.order_ref)).toContain("SO-2025-0125");
  });

  it("dates the order today (UTC) when ordered_on is left out, starting that year's numbering", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const order = structured<Created>(
      await create({ customer_id: customers["Blue Harbor Cafe"], lines: [{ product_id: products["Desk Lamp"], quantity: 1 }] }),
    );
    expect(order.ordered_on).toBe(today);
    expect(order.order_ref).toMatch(new RegExp(`^SO-${today.slice(0, 4)}-\\d{4}$`));
  });

  it("gives orders created at the same moment different, consecutive references", async () => {
    const replies = await Promise.all(
      Array.from({ length: 5 }, () =>
        create({
          customer_id: customers["Blue Harbor Cafe"],
          ordered_on: "2025-06-15",
          lines: [{ product_id: products["Desk Lamp"], quantity: 1 }],
        }),
      ),
    );
    const refs = replies.map((r) => structured<Created>(r).order_ref).sort();
    expect(refs).toEqual(["SO-2025-0126", "SO-2025-0127", "SO-2025-0128", "SO-2025-0129", "SO-2025-0130"]);
  });

  it("writes all of the order or none of it: a failing line rolls back the header too", async () => {
    const before = await orderCount();
    // Straight to the transaction, past the tool's own checks, so the second
    // line breaks the database's quantity > 0 rule AFTER the header is written.
    await expect(
      forTenant(
        { orgId, database: "HYPERDRIVE" },
        (client) =>
          createOrder(client, orgId, {
            customerId: customers["Blue Harbor Cafe"]!,
            orderedOn: "2025-12-31",
            lines: [
              { product_id: products["Desk Lamp"]!, quantity: 1 },
              { product_id: products["Office Chair"]!, quantity: 0 },
            ],
          }),
        { readOnly: false },
      ),
    ).rejects.toMatchObject({ code: "23514" }); // check_violation
    expect(await orderCount()).toEqual(before);
  });

  it("refuses an id from another company with exactly the same words as an id that doesn't exist", async () => {
    const before = await orderCount();
    const attempt = (productId: number) =>
      create({ customer_id: customers["Blue Harbor Cafe"], lines: [{ product_id: productId, quantity: 1 }] }).then(errorText);

    const otherCompanys = await attempt(OTHER_COMPANYS_PRODUCT);
    const missing = await attempt(999_999);
    expect(otherCompanys).toContain("No order was created");
    expect(otherCompanys).toContain("get_sales_summary");
    expect(otherCompanys.replace(String(OTHER_COMPANYS_PRODUCT), "ID")).toBe(missing.replace("999999", "ID"));
    expect(otherCompanys).not.toContain("Secret Prototype");

    const noCustomer = errorText(await create({ customer_id: 999_999, lines: [{ product_id: products["Desk Lamp"], quantity: 1 }] }));
    expect(noCustomer).toContain("the customer_id isn't in this company's records");
    expect(await orderCount()).toEqual(before);
  });

  it.each([
    [{ lines: [{ product_id: 1, quantity: 1 }] }, "customer_id must be a whole number"],
    [{ customer_id: "5", lines: [{ product_id: 1, quantity: 1 }] }, "customer_id must be a whole number"],
    [{ customer_id: 1, lines: [] }, "lines must have at least one product"],
    [{ customer_id: 1, lines: [{ product_id: 1, quantity: 0 }] }, "quantity must be at least 1"],
    [{ customer_id: 1, lines: [{ product_id: 1, quantity: 2.5 }] }, "quantity must be a whole number"],
    [{ customer_id: 1, lines: [{ product_id: 1, quantity: 10_001 }] }, "quantity can be at most 10000"],
    [{ customer_id: 1, lines: [{ product_id: 1, quantity: 1, unit_price: "0.01" }] }, "the price comes from the catalog"],
    [{ customer_id: 1, ordered_on: "31/12/2025", lines: [{ product_id: 1, quantity: 1 }] }, "YYYY-MM-DD"],
    [{ customer_id: 1, lines: [{ product_id: 1, quantity: 1 }], org_id: "x" }, "company always comes from the user's sign-in"],
  ])("rejects %j before touching the database, saying how to fix it", async (args, hint) => {
    expect(errorText(await create(args))).toContain(hint);
  });

  it("refuses a product listed twice and a date in the future, and creates nothing", async () => {
    const before = await orderCount();
    const lamp = products["Desk Lamp"]!;
    const twice = errorText(
      await create({
        customer_id: customers["Blue Harbor Cafe"],
        lines: [
          { product_id: lamp, quantity: 1 },
          { product_id: lamp, quantity: 2 },
        ],
      }),
    );
    expect(twice).toContain(`product_id ${lamp} appears on more than one line`);

    const future = errorText(
      await create({ customer_id: customers["Blue Harbor Cafe"], ordered_on: "2999-01-01", lines: [{ product_id: lamp, quantity: 1 }] }),
    );
    expect(future).toContain("is in the future");
    expect(await orderCount()).toEqual(before);
  });

  it("keeps the price paid when the list price changes later (the copy on purpose)", async () => {
    const lamp = products["Desk Lamp"]!;
    await withOwner((client) =>
      client.query("UPDATE products SET list_price = 30.00 WHERE org_id = $1 AND product_id = $2", [orgId, lamp]),
    );
    const paid = await withOwner(async (client) => {
      const { rows } = await client.query<{ unit_price: string }>(
        `SELECT i.unit_price::text AS unit_price
         FROM order_items i JOIN orders o USING (org_id, order_id)
         WHERE o.org_id = $1 AND o.order_ref = 'SO-2025-0125' AND i.product_id = $2`,
        [orgId, lamp],
      );
      return rows[0]?.unit_price;
    });
    expect(paid).toBe("26.50");

    // New orders get the new price.
    const order = structured<Created>(
      await create({ customer_id: customers["Blue Harbor Cafe"], lines: [{ product_id: lamp, quantity: 1 }] }),
    );
    expect(order.lines[0]?.unit_price).toBe("30.00");
  });
});
