import { signUpAndGetToken, type SignedIn } from "../oauth";
import { withOwner } from "./owner";
import { seedTestCompany } from "./seed";

/**
 * Two companies for the isolation tests: A, the caller, and B, the company
 * whose rows must never reach A.
 *
 * Both get the demo year, so their ordinary rows look alike. B also gets one
 * row in every table that is unmistakably B's ("B Secret ..."), so a leak is
 * easy to see in any result: search it for MARKER. Their IDs (9001) don't
 * exist in A, so "B's id" and "an id that doesn't exist" are both testable.
 */
export const MARKER = "B Secret";
export const B_ID = 9001;
export const B_ORDER_REF = "SO-B-SECRET";

/** What company A owns after seeding: the demo year, exactly. */
export const A_COUNTS = { categories: 4, customers: 11, products: 13, orders: 124, order_items: 248, flat_sales: 244 };
export const A_REVENUE = "45822.50";

export type Companies = { a: SignedIn; b: SignedIn };

export async function twoCompanies(label: string): Promise<Companies> {
  const [a, b] = await Promise.all([signUpAndGetToken(`${label} A`), signUpAndGetToken(`${label} B`)]);
  await Promise.all([seedTestCompany(a.orgId), seedTestCompany(b.orgId)]);

  // B's own rows, written as B: the owner sets the company like the seed does.
  await withOwner(async (client) => {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [b.orgId]);
    const params = [b.orgId, B_ID];
    await client.query(`INSERT INTO categories (org_id, category_id, name) VALUES ($1, $2, '${MARKER} Category')`, params);
    await client.query(
      `INSERT INTO customers (org_id, customer_id, name, email, city)
       VALUES ($1, $2, '${MARKER} Customer', 'secret@b-company.example', 'B City')`,
      params,
    );
    await client.query(
      `INSERT INTO products (org_id, product_id, name, category_id, list_price)
       VALUES ($1, $2, '${MARKER} Product', $2, 77.00)`,
      params,
    );
    await client.query(
      `INSERT INTO orders (org_id, order_id, order_ref, customer_id, ordered_on)
       VALUES ($1, $2, '${B_ORDER_REF}', $2, DATE '2025-06-01')`,
      params,
    );
    await client.query(
      `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       VALUES ($1, $2, 1, $2, 3, 77.00)`,
      params,
    );
    await client.query(
      `INSERT INTO staging.flat_sales
         (org_id, order_ref, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
       VALUES ($1, '${B_ORDER_REF}', DATE '2025-06-01', '${MARKER} Customer', 'secret@b-company.example', 'B City',
               '${MARKER} Product', '${MARKER} Category', '77.00', '3')`,
      [b.orgId],
    );
    await client.query("COMMIT");
  });
  return { a, b };
}

/** How many rows company `orgId` has in each table the Worker can read, counted by the owner. */
export async function countsFor(orgId: string): Promise<Record<string, number>> {
  return withOwner(async (client) => {
    const { rows } = await client.query<Record<string, number>>(
      `SELECT (SELECT count(*)::int FROM categories  WHERE org_id = $1) AS categories,
              (SELECT count(*)::int FROM customers   WHERE org_id = $1) AS customers,
              (SELECT count(*)::int FROM products    WHERE org_id = $1) AS products,
              (SELECT count(*)::int FROM orders      WHERE org_id = $1) AS orders,
              (SELECT count(*)::int FROM order_items WHERE org_id = $1) AS order_items,
              (SELECT count(*)::int FROM staging.flat_sales WHERE org_id = $1) AS flat_sales`,
      [orgId],
    );
    return rows[0]!;
  });
}
