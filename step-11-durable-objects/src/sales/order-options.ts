import type { ClientBase } from "pg";
import { z } from "zod";

/**
 * open_order_form: the customers and products an order can be placed for, so
 * the order form can offer them as choices and send create_order real ids.
 *
 * Capped at OPTIONS_MAX each, by name. A widget payload should stay small
 * (the host passes it to the iframe and may count it against the model's
 * context too); *_total says when the list was cut, so the form and the model
 * can say so. A company with thousands of products would need a search field
 * that calls find_products instead.
 */
export const OPTIONS_MAX = 100;

export const OrderOptions = z.object({
  customers: z.array(z.object({ id: z.number().int(), name: z.string(), city: z.string() })),
  customers_total: z.number().int().describe("How many customers the company has in all."),
  products: z.array(
    z.object({
      id: z.number().int(),
      name: z.string(),
      sku: z.string().nullable(),
      list_price: z.string().describe("Today's list price, decimal text. create_order charges this."),
    }),
  ),
  products_total: z.number().int().describe("How many products the company has in all."),
});
export type OrderOptions = z.infer<typeof OrderOptions>;

export async function orderOptions(client: ClientBase, orgId: string): Promise<OrderOptions> {
  // count(*) OVER () counts every row before LIMIT cuts the list.
  const customers = await client.query<{ id: number; name: string; city: string; total: number }>(
    `SELECT customer_id AS id, name, city, count(*) OVER ()::int AS total
     FROM customers
     WHERE org_id = $1
     ORDER BY name, customer_id
     LIMIT $2`,
    [orgId, OPTIONS_MAX],
  );
  const products = await client.query<{ id: number; name: string; sku: string | null; list_price: string; total: number }>(
    `SELECT product_id AS id, name, sku, list_price::text AS list_price, count(*) OVER ()::int AS total
     FROM products
     WHERE org_id = $1
     ORDER BY name, product_id
     LIMIT $2`,
    [orgId, OPTIONS_MAX],
  );
  return {
    customers: customers.rows.map(({ id, name, city }) => ({ id, name, city })),
    customers_total: customers.rows[0]?.total ?? 0,
    products: products.rows.map(({ id, name, sku, list_price }) => ({ id, name, sku, list_price })),
    products_total: products.rows[0]?.total ?? 0,
  };
}
