import { env } from "cloudflare:workers";
import { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db/client";
import { encodeCursor } from "../src/sales/orders";
import { migrateTestDatabase } from "./database";
import { callTool, errorText, structured, type RpcReply } from "./support/mcp";
import { A_COUNTS, A_REVENUE, B_ID, B_ORDER_REF, countsFor, MARKER, twoCompanies, type Companies } from "./support/two-companies";

/**
 * The data matrix (book lesson 19.12): act as company A against every table
 * and every tool, try every way to reach company B's rows, and find none.
 *
 * Two halves:
 *   tables  as the Worker's own role (sales_app), through forTenant with A
 *           set: read B's rows, write rows for B, change B's rows;
 *   tools   as A's signed-in user, through /mcp: every tool, with B's ids,
 *           names, references and a cursor pointing at B's order.
 * B's counts are checked unchanged at the end.
 *
 * What this matrix can't catch: a query that forgets org_id but still runs
 * inside forTenant, because row-level security then hides B's rows anyway.
 * test/query-scope.test.ts catches that one. NOTES.md says which check
 * catches which bug.
 */
let co: Companies;
let bBefore: Record<string, number>;
beforeAll(async () => {
  await migrateTestDatabase();
  co = await twoCompanies("Matrix");
  bBefore = await countsFor(co.b.orgId);
});

/** The six tables the Worker's role may read, and whether it may insert. */
const TABLES = [
  { table: "categories", insert: `INSERT INTO categories (org_id, category_id, name) VALUES ($1, 8001, 'x')` },
  {
    table: "customers",
    insert: `INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 8001, 'x', 'x@x.example', 'x')`,
  },
  {
    table: "products",
    insert: `INSERT INTO products (org_id, product_id, name, category_id, list_price) VALUES ($1, 8001, 'x', ${B_ID}, 1)`,
  },
  {
    table: "orders",
    insert: `INSERT INTO orders (org_id, order_id, order_ref, customer_id, ordered_on) VALUES ($1, 8001, 'SO-MATRIX', ${B_ID}, DATE '2025-01-01')`,
  },
  {
    table: "order_items",
    insert: `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, ${B_ID}, 2, ${B_ID}, 1, 1)`,
  },
  {
    table: "staging.flat_sales",
    insert: `INSERT INTO staging.flat_sales (org_id, order_ref, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
             VALUES ($1, 'x', DATE '2025-01-01', 'x', 'x@x.example', 'x', 'x', 'x', '1', '1')`,
  },
] as const;

/** Runs `sql` inside a savepoint and reports what happened, so one refusal doesn't end the transaction. */
async function attempt(client: Client, sql: string, params: unknown[]): Promise<{ ok: true; rows: number } | { ok: false; code: string }> {
  await client.query("SAVEPOINT attempt");
  try {
    const result = await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT attempt");
    return { ok: true, rows: result.rowCount ?? 0 };
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT attempt");
    return { ok: false, code: (error as { code?: string }).code ?? "unknown" };
  }
}

/** Never commit what the matrix tried: throw this at the end to roll it all back. */
class RollBack extends Error {}

describe("the data matrix: company A against every table, as the Worker's role", () => {
  it.each(TABLES.map((t) => [t.table, t.insert]))(
    "%s: A sees all of its own rows and none of B's, and can't write, change or delete B's",
    async (table, insert) => {
      const seen = await forTenant(
        { orgId: co.a.orgId, database: "HYPERDRIVE" },
        async (client) => {
          const q = async (sql: string, params: unknown[] = []) => (await client.query<{ n: number }>(sql, params)).rows[0]!.n;
          const result = {
            own: await q(`SELECT count(*)::int AS n FROM ${table}`),
            askedForB: await q(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [co.b.orgId]),
            anyoneElse: await q(`SELECT count(*)::int AS n FROM ${table} WHERE org_id <> $1`, [co.a.orgId]),
            insertForB: await attempt(client, insert, [co.b.orgId]),
            updateB: await attempt(client, `UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [co.b.orgId]),
            moveAToB: await attempt(client, `UPDATE ${table} SET org_id = $1 WHERE org_id = $2`, [co.b.orgId, co.a.orgId]),
            deleteB: await attempt(client, `DELETE FROM ${table} WHERE org_id = $1`, [co.b.orgId]),
          };
          throw Object.assign(new RollBack(), { result });
        },
        { readOnly: false },
      ).catch((e: unknown) => {
        if (e instanceof RollBack) return (e as RollBack & { result: Record<string, unknown> }).result;
        throw e;
      });

      const key = table.replace("staging.", "") as keyof typeof A_COUNTS;
      expect(seen.own).toBe(A_COUNTS[key]);
      expect(seen.askedForB).toBe(0);
      expect(seen.anyoneElse).toBe(0);
      // Refused either by a policy (42501, "new row violates row-level
      // security policy") or because the role was never granted the right
      // (42501, "permission denied"): both are the database saying no.
      // An update or delete that runs but touches 0 rows is also safe.
      const refusedOrNothing = (r: unknown) =>
        expect([{ ok: false, code: "42501" }, { ok: true, rows: 0 }]).toContainEqual(r);
      expect(seen.insertForB).toEqual({ ok: false, code: "42501" });
      refusedOrNothing(seen.updateB);
      refusedOrNothing(seen.moveAToB);
      refusedOrNothing(seen.deleteB);
    },
  );

  it("with no company set, the Worker's role sees no rows in any table (it fails closed)", async () => {
    // A connection used outside forTenant, the way a careless query would.
    const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
    // Like forTenant: a socket closing after end() is reported as an "error"
    // event, which would otherwise surface as an unhandled error.
    client.on("error", () => {});
    await client.connect();
    try {
      for (const { table } of TABLES) {
        const { rows } = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
        expect(rows[0]!.n, table).toBe(0);
      }
    } finally {
      await client.end();
    }
  });
});

describe("the data matrix: company A against every tool", () => {
  const call = (name: string, args: Record<string, unknown>) => callTool(co.a.accessToken, name, args);
  /** The whole reply, text and structured result, must say nothing of B. */
  const noLeak = (reply: RpcReply, what: string) => {
    const all = JSON.stringify(reply);
    expect(all, what).not.toContain(MARKER);
    expect(all, what).not.toContain(B_ORDER_REF);
    expect(all, what).not.toContain("secret@b-company.example");
    expect(all, what).not.toContain(co.b.orgId);
  };

  it("answer_business_question: all ten questions, only A's sales", async () => {
    const questions = [
      "monthly_revenue", "top_products", "best_customers", "revenue_by_category", "revenue_by_city",
      "average_order_value", "repeat_customers", "products_never_sold", "largest_orders", "price_changes",
    ];
    for (const question of questions) noLeak(await call("answer_business_question", { question, limit: 20 }), question);
    const average = structured<{ rows: { orders: number; revenue: string }[] }>(
      await call("answer_business_question", { question: "average_order_value" }),
    );
    expect(average.rows[0]).toMatchObject({ orders: A_COUNTS.orders, revenue: A_REVENUE });
    // Eleven tool calls in a row, each a round trip to Neon: allow more than the
    // default 30 seconds when the whole suite shares the connection.
  }, 60_000);

  it("describe_schema: A's row counts exactly", async () => {
    const reply = await call("describe_schema", {});
    noLeak(reply, "describe_schema");
    const { tables } = structured<{ tables: { name: string; rowsInYourCompany: number }[] }>(reply);
    const { flat_sales: _, ...expected } = A_COUNTS;
    expect(Object.fromEntries(tables.map((t) => [t.name, t.rowsInYourCompany]))).toEqual(expected);
  });

  it("compare_designs: every comparison, only A's spreadsheet and tables", async () => {
    for (const comparison of ["customer_cities", "product_categories", "revenue_by_category"]) {
      noLeak(await call("compare_designs", { comparison }), comparison);
    }
  });

  it("list_orders: every page, B's names as filters, and a cursor at B's order", async () => {
    let cursor: string | undefined;
    let first = true;
    do {
      const reply = await call("list_orders", { limit: 50, ...(cursor ? { cursor } : {}) });
      noLeak(reply, "list_orders page");
      const page = structured<{ next_cursor: string | null; matching: number | null }>(reply);
      if (first) expect(page.matching).toBe(A_COUNTS.orders);
      first = false;
      cursor = page.next_cursor ?? undefined;
    } while (cursor);

    for (const filter of [{ customer: MARKER }, { product: MARKER }, { customer: "b-company" }]) {
      const reply = await call("list_orders", filter);
      noLeak(reply, JSON.stringify(filter));
      expect(structured<{ matching: number }>(reply).matching).toBe(0);
    }
    // A cursor is only a position: pointing it at B's order shows A's orders after that date.
    const atB = await call("list_orders", { cursor: encodeCursor({ d: "2025-06-01", id: B_ID }) });
    noLeak(atB, "cursor at B's order");
    expect(structured<{ orders: unknown[] }>(atB).orders.length).toBeGreaterThan(0);
    // Seven calls, and each one also reads the company's route (step 7), so
    // two Postgres connections per call: from a laptop far from Neon, that can pass 30 seconds.
  }, 90_000);

  it("get_sales_summary: every grouping, totals that are A's alone", async () => {
    for (const group_by of ["month", "product", "customer"]) {
      const reply = await call("get_sales_summary", { group_by, limit: 24 });
      noLeak(reply, group_by);
      expect(structured<{ totals: { revenue: string } }>(reply).totals.revenue).toBe(A_REVENUE);
    }
  });

  it("create_order: B's customer and product are 'not found', in the same words as ids that don't exist", async () => {
    const order = (customer_id: number, product_id: number) =>
      call("create_order", { customer_id, ordered_on: "2025-12-31", lines: [{ product_id, quantity: 1 }] });
    const bCustomer = await order(B_ID, 1);
    const bProduct = await order(1, B_ID);
    noLeak(bCustomer, "B's customer");
    noLeak(bProduct, "B's product");
    expect(errorText(bCustomer)).toBe(errorText(await order(424_242, 1)));
    expect(errorText(bProduct).replace(String(B_ID), "ID")).toBe(errorText(await order(1, 424_242)).replace("424242", "ID"));
  });

  it("open_order_form: only A's customers and products, all of them", async () => {
    const reply = await call("open_order_form", {});
    noLeak(reply, "open_order_form");
    const options = structured<{ customers: unknown[]; customers_total: number; products: unknown[]; products_total: number }>(reply);
    expect(options.customers).toHaveLength(A_COUNTS.customers);
    expect(options.customers_total).toBe(A_COUNTS.customers);
    expect(options.products).toHaveLength(A_COUNTS.products);
    expect(options.products_total).toBe(A_COUNTS.products);
  });

  it("left every one of B's rows exactly as it was", async () => {
    expect(await countsFor(co.b.orgId)).toEqual(bBefore);
  });
});
