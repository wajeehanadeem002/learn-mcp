/**
 * The normalized schema's rules, enforced by Postgres itself, against a fresh
 * database built by the real migrations. Each check that writes runs in a
 * transaction that is rolled back, so checks can't affect each other.
 */
import { Client, DatabaseError } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DEMO_ORG_ID, seedCompany } from "../../db/seed.ts";
import {
  applyRealMigrations,
  createTestDatabase,
  dropTestDatabase,
  newTestDatabaseName,
  testDatabaseUrl,
} from "../support/test-database.ts";

const ORG_A = "org_a_test";
const ORG_B = "org_b_test";
const name = newTestDatabaseName();
let db: Client;

beforeAll(async () => {
  await createTestDatabase(name);
  db = new Client({ connectionString: testDatabaseUrl(name) });
  db.on("error", (error) => console.error("Postgres connection error (schema test)", error));
  await db.connect();
  await applyRealMigrations(db);
  // Company A gets a copy of the demo data; company B has none.
  await seedCompany(db, ORG_A);
});

afterAll(async () => {
  await db?.end();
  await dropTestDatabase(name);
});

/** Runs `sql` in a transaction that is always rolled back. */
async function attempt(sql: string, params: unknown[] = []): Promise<void> {
  await db.query("BEGIN");
  try {
    await db.query(sql, params);
  } finally {
    await db.query("ROLLBACK");
  }
}

/** Expects Postgres to refuse `sql` with this SQLSTATE code. */
async function expectRefused(sql: string, params: unknown[], code: string): Promise<void> {
  const error = await attempt(sql, params).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error, `expected Postgres to refuse: ${sql}`).toBeInstanceOf(DatabaseError);
  expect((error as DatabaseError).code).toBe(code);
}

const FOREIGN_KEY = "23503";
const UNIQUE = "23505";
const CHECK = "23514";

describe("the company is in every key", () => {
  it("refuses an order that points at another company's customer", async () => {
    // Customer 1 exists in the demo company and in company A, but not in B.
    await expectRefused(
      "INSERT INTO orders (org_id, order_ref, customer_id, ordered_on) VALUES ($1, 'X-1', 1, DATE '2026-01-01')",
      [ORG_B],
      FOREIGN_KEY,
    );
  });

  it("refuses an order line that points at another company's order or product", async () => {
    // Company B has no orders or products; A and the demo company do.
    await expectRefused(
      "INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 1, 9, 1, 1, 1.00)",
      [ORG_B],
      FOREIGN_KEY,
    );
  });

  it("refuses a company ID that isn't one", async () => {
    await expectRefused(
      "INSERT INTO categories (org_id, name) VALUES ($1, 'Tools')",
      ["not a company id!"],
      CHECK,
    );
  });
});

describe("NOT NULL, CHECK and UNIQUE", () => {
  it("refuses a quantity of zero and a negative price", async () => {
    await expectRefused(
      "INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 1, 9, 1, 0, 1.00)",
      [ORG_A],
      CHECK,
    );
    await expectRefused(
      "INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 1, 9, 1, 1, -1.00)",
      [ORG_A],
      CHECK,
    );
  });

  it("refuses a second customer with the same email in one company, but allows it in another", async () => {
    await expectRefused(
      "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Copy', 'orders@aminatraders.example', 'Karachi')",
      [ORG_A],
      UNIQUE,
    );
    await attempt(
      "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Amina Traders', 'orders@aminatraders.example', 'Karachi')",
      [ORG_B],
    );
  });

  it("refuses a malformed email and a missing city", async () => {
    await expectRefused("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'X', 'not-an-email', 'Lahore')", [ORG_B], CHECK);
    await expectRefused("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'X', 'x@y.example', NULL)", [ORG_B], "23502");
  });
});

describe("the anomalies of the flat table are gone", () => {
  it("can add a product before anyone buys it (insert anomaly)", async () => {
    await attempt(
      `INSERT INTO products (org_id, name, category_id, list_price)
       SELECT $1::text, 'Monitor Stand', category_id, 45.00 FROM categories WHERE org_id = $1::text AND name = 'Furniture'`,
      [ORG_A],
    );
  });

  it("keeps the customer and the product when their only order is deleted (delete anomaly)", async () => {
    await db.query("BEGIN");
    try {
      await db.query("DELETE FROM orders WHERE org_id = $1 AND order_ref = 'SO-2025-0121'", [ORG_A]);
      const { rows } = await db.query<{ customers: number; products: number; lines: number }>(
        `SELECT (SELECT count(*)::int FROM customers WHERE org_id = $1 AND email = 'hello@kestrelstudio.example') AS customers,
                (SELECT count(*)::int FROM products WHERE org_id = $1 AND name = 'Monitor Arm') AS products,
                (SELECT count(*)::int FROM order_items i JOIN orders o USING (org_id, order_id)
                  WHERE o.org_id = $1 AND o.order_ref = 'SO-2025-0121') AS lines`,
        [ORG_A],
      );
      expect(rows[0]).toEqual({ customers: 1, products: 1, lines: 0 });
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("changes a customer's city in exactly one row (update anomaly)", async () => {
    await db.query("BEGIN");
    try {
      const result = await db.query(
        "UPDATE customers SET city = 'Hyderabad' WHERE org_id = $1 AND email = 'orders@aminatraders.example'",
        [ORG_A],
      );
      expect(result.rowCount).toBe(1);
    } finally {
      await db.query("ROLLBACK");
    }
  });
});

describe("seeding a company", () => {
  it("leaves only the demo company (from the migrations) and the seeded one", async () => {
    const { rows } = await db.query<{ org_id: string }>(
      "SELECT DISTINCT org_id FROM orders UNION SELECT DISTINCT org_id FROM customers ORDER BY 1",
    );
    expect(rows).toEqual([{ org_id: DEMO_ORG_ID }, { org_id: ORG_A }]);
  });

  it("copies every demo row into the company", async () => {
    const { rows } = await db.query<{ table: string; demo: number; copy: number }>(
      `SELECT t.table, t.demo::int, t.copy::int FROM (VALUES
         ('categories',  (SELECT count(*) FROM categories  WHERE org_id = $1), (SELECT count(*) FROM categories  WHERE org_id = $2)),
         ('customers',   (SELECT count(*) FROM customers   WHERE org_id = $1), (SELECT count(*) FROM customers   WHERE org_id = $2)),
         ('products',    (SELECT count(*) FROM products    WHERE org_id = $1), (SELECT count(*) FROM products    WHERE org_id = $2)),
         ('orders',      (SELECT count(*) FROM orders      WHERE org_id = $1), (SELECT count(*) FROM orders      WHERE org_id = $2)),
         ('order_items', (SELECT count(*) FROM order_items WHERE org_id = $1), (SELECT count(*) FROM order_items WHERE org_id = $2)),
         ('flat_sales',  (SELECT count(*) FROM staging.flat_sales WHERE org_id = $1), (SELECT count(*) FROM staging.flat_sales WHERE org_id = $2))
       ) AS t ("table", demo, copy)`,
      [DEMO_ORG_ID, ORG_A],
    );
    expect(rows).toEqual([
      { table: "categories", demo: 4, copy: 4 },
      { table: "customers", demo: 11, copy: 11 },
      { table: "products", demo: 13, copy: 13 },
      { table: "orders", demo: 124, copy: 124 },
      { table: "order_items", demo: 248, copy: 248 },
      { table: "flat_sales", demo: 244, copy: 244 },
    ]);
  });

  it("refuses to seed the same company twice, or the demo company itself", async () => {
    await expect(seedCompany(db, ORG_A)).rejects.toThrow(/already has sales data/);
    await expect(seedCompany(db, DEMO_ORG_ID)).rejects.toThrow(/demo company itself/);
    const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [ORG_A]);
    expect(rows[0].n).toBe(124);
  });
});
