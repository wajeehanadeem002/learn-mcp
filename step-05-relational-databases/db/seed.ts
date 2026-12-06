/**
 * Copies the demo company's sales data into another company, so a signed-in
 * user of that company has data to ask about.
 *
 * The migrations load the sample data once, into the demo company
 * ('demo-stockroom'), which nobody can sign in to. Your account belongs to
 * the company Better Auth made for you in step 4, with its own ID. Every tool
 * only reads rows whose org_id is the caller's company, so until this runs,
 * your company has no sales.
 *
 * Runs in Node (npm run pg:seed), never in the Worker. It takes the company
 * ID as an argument because YOU run it; MCP tools never accept one.
 */
import type { ClientBase } from "pg";

export const DEMO_ORG_ID = "demo-stockroom";

/** Better Auth's IDs, checked again by the database's tenant_id domain. */
const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

export type SeedResult = { orgId: string; copied: Record<string, number> };

/**
 * Copies the demo data into `orgId`, in one transaction: all of it or none.
 * Refuses if that company already has sales data, so running it twice never
 * duplicates anything.
 */
export async function seedCompany(client: ClientBase, orgId: string): Promise<SeedResult> {
  if (!ORG_ID.test(orgId)) throw new Error(`"${orgId}" doesn't look like a company ID (letters, digits, - and _).`);
  if (orgId === DEMO_ORG_ID) throw new Error("That is the demo company itself. Pass your own company's ID.");

  await client.query("BEGIN");
  try {
    const existing = await client.query<{ rows: number }>(
      `SELECT (SELECT count(*) FROM public.customers WHERE org_id = $1)
            + (SELECT count(*) FROM staging.flat_sales WHERE org_id = $1) AS rows`,
      [orgId],
    );
    if (Number(existing.rows[0].rows) > 0) {
      throw new Error(`Company ${orgId} already has sales data, so nothing was copied.`);
    }

    // Parents before children, so every foreign key finds its row. IDs are
    // copied as they are: they only have to be unique WITHIN a company,
    // because every key starts with org_id.
    const copied: Record<string, number> = {};
    const copy = async (table: string, sql: string) => {
      const result = await client.query(sql, [orgId, DEMO_ORG_ID]);
      copied[table] = result.rowCount ?? 0;
    };
    await copy(
      "categories",
      `INSERT INTO public.categories (org_id, category_id, name)
       SELECT $1, category_id, name FROM public.categories WHERE org_id = $2`,
    );
    await copy(
      "customers",
      `INSERT INTO public.customers (org_id, customer_id, name, email, city)
       SELECT $1, customer_id, name, email, city FROM public.customers WHERE org_id = $2`,
    );
    await copy(
      "products",
      `INSERT INTO public.products (org_id, product_id, name, category_id, list_price)
       SELECT $1, product_id, name, category_id, list_price FROM public.products WHERE org_id = $2`,
    );
    await copy(
      "orders",
      `INSERT INTO public.orders (org_id, order_id, order_ref, customer_id, ordered_on)
       SELECT $1, order_id, order_ref, customer_id, ordered_on FROM public.orders WHERE org_id = $2`,
    );
    await copy(
      "order_items",
      `INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT $1, order_id, line_no, product_id, quantity, unit_price FROM public.order_items WHERE org_id = $2`,
    );
    // The flat spreadsheet too, so compare_designs has both sides to compare.
    await copy(
      "staging.flat_sales",
      `INSERT INTO staging.flat_sales
         (org_id, order_ref, order_date, customer_name, customer_email, customer_city,
          product_name, category, unit_price, quantity)
       SELECT $1, order_ref, order_date, customer_name, customer_email, customer_city,
              product_name, category, unit_price, quantity
       FROM staging.flat_sales WHERE org_id = $2 ORDER BY line_id`,
    );

    await client.query("COMMIT");
    return { orgId, copied };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
