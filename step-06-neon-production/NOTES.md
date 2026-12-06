# Step 06 notes

**Live server:** https://learn-mcp-step-06.wajeeha-mcp.workers.dev/mcp (deployed 2026-12-06, version 638c5ceb)

## Row-level security: which check catches which bug

Three checks guard company isolation, and each catches something the others miss:

| Check | File | What it does |
| --- | --- | --- |
| Catalog check | `test/node/catalog.test.ts` | Reads the policies and grants from the Postgres catalog: every company table has row-level security enabled and forced, one policy whose `WITH CHECK` equals its `USING`, no `TRUNCATE`, and no `SECURITY DEFINER` function, non-`security_invoker` view or materialized view the Worker's role can reach. |
| Data matrix | `test/isolation.test.ts` | Acts as company A, as the Worker's own role (`sales_app`) through `forTenant`, against every table (read, insert, update, delete B's rows) and every tool (with B's ids, names, references and a cursor at B's order). B must never show up and B's rows must be unchanged. |
| Query-scope check | `test/query-scope.test.ts` | Runs every tool query twice for company A: as `sales_app` with row-level security, and as the owner, which has `BYPASSRLS`, so only the query's own `WHERE` keeps it to A. The two answers must be identical. |

I planted three bugs, one at a time, ran the checks, then removed each bug.

| Planted bug | Caught by | What failed |
| --- | --- | --- |
| 1. The `orders` policy got `WITH CHECK (true)` (a temporary migration `0007`) | Catalog check **and** data matrix | Catalog: the policy's `with_check` was `true` instead of the `org_id = current_setting(...)` expression. Matrix: inserting an order for company B **succeeded** (`{ ok: true, rows: 1 }`) instead of being refused with `42501`. |
| 2. `list_orders` ran its query on a raw connection, outside `forTenant` | Data matrix | With no company set, row-level security failed closed: `list_orders` returned 0 orders where A has 124. |
| 3. `describe_schema` counted `orders` with no `org_id` in its `WHERE` | Query-scope check only | The matrix **passed** (36 of 37 tests green), because row-level security still hid B's rows from `sales_app`. The query-scope check failed: run as the owner, the orders count was 622 (every company in the test database) instead of A's 124. |

Why a policy with **no** `WITH CHECK` isn't bug 1: PostgreSQL then checks new rows with the `USING` expression, so it doesn't leak. Only an explicit `WITH CHECK (true)` opens writes to any company.

Why bug 3 matters even though nothing leaked: the query now depends on row-level security alone. One policy mistake, or the query moving to a role with `BYPASSRLS`, and it leaks. The code should say what it means, and the database should back it up: two layers, each tested on its own.

The query-scope check only proves anything if the owner really bypasses row-level security, so its first test checks `rolbypassrls` on the owner (Neon's `neondb_owner` has it).

## Other gaps closed (book lesson 19.10)

- **Same "not found" either way.** `create_order` gives the identical message whether a customer or product id doesn't exist or belongs to another company; the matrix compares the two replies word for word.
- **No `TRUNCATE`.** Row-level security doesn't apply to `TRUNCATE`, so migration `0006` revokes it from `sales_app`, from `PUBLIC` and from the owner.
- **No back doors.** The catalog check fails if `sales_app` can run a `SECURITY DEFINER` function or read a view that isn't `security_invoker` or a materialized view: each would run without the caller's policies.
- **Rows stay out of logs and errors.** `errorSummary()` logs only the error's name, code, constraint and table, never its message or `DETAIL` (which can hold row values). `test/db.test.ts` raises a unique violation whose detail contains an email and checks it appears in neither the log nor the reply.
- **The company comes only from the verified token.** `forTenant` sets `app.tenant_id` from the identity resolved from the access token, as a query parameter, inside the transaction (`set_config(..., true)`), so it ends with the transaction and can't leak through Hyperdrive's connection pool.

## Testing in the clients

- **Claude (Claude Desktop, Chat view):** added `Wajeeha step 06` as a custom connector, signed up, and seeded my company on the production branch. Then:
  - "List my 10 most recent orders" and "Show me the next page": `list_orders` paged with the cursor, with no order skipped or repeated.
  - "What are my top 5 products by revenue?": `get_sales_summary`, total 45,822.50, the same as the tests.
  - Created order `SO-2026-0001` for Amina Traders (3 × Notebook A5, 1 × Gel Pens 10-pack, total 17.45) at today's list prices. See `claude.png`.
- **Bugs found while testing, then fixed and redeployed:**
  - The `list_orders` text didn't include the cursor value (only `structuredContent` had it), so Claude paged with a date filter instead. The text also listed only 10 of the 20 orders on a page. Now the text has the cursor and every order.
  - The `get_sales_summary` text had names but no ids, so Claude couldn't call `create_order`. Now every product and customer row shows its id. The same check fixed `answer_business_question`, `list_company_members` and `create_order`.
  - Lesson: Claude chat reads the text content, so every value a follow-up call needs must be in the text.
- **ChatGPT:** not tested. I don't have my own ChatGPT account yet.
- **Hyperdrive:** the Hyperdrive config `learn-mcp-step-06` logs in as `sales_app`, with caching disabled.

## Project defence

Video: optional for this step per instructor, not recorded.

## Practice questions

Practice: not attempted yet (optional, not part of the submission checklist).

## Reflection

- **What I learned:** The database itself can keep each company's rows apart with row-level security, so one missing `WHERE` doesn't leak data. The server connects through Hyperdrive with a small role that can't change the schema or skip the policies.
- **What was hard and how I got past it:** Testing in Claude chat showed that tools worked in the tests but not for Claude, because the cursor and the ids were only in the structured result. I reported what Claude said, and the text was fixed and redeployed.
- **What I will learn next on my own:** I want to understand row-level security policies and connection pooling better, and test with ChatGPT when I have my own account.