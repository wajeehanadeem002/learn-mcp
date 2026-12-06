**Live MCP URL:** https://learn-mcp-step-05.wajeeha-mcp.workers.dev/mcp

# Step 05 notes: relational databases and normal forms

Worker: `learn-mcp-step-05`. D1 sign-in database: `learn-mcp-step-05-auth` (auth only). Business data: Neon project `neon-almond-ridge`, branch `step-05` (graded) and `step-05-dev` (experiments and test runs). No KV namespace: the notes tools are replaced by sales data.

## Migrations

| File | What it does |
| --- | --- |
| `0001_staging_flat_sales.sql` | Loads the demo company's 2025 spreadsheet as is into `staging.flat_sales` (244 rows, 124 orders) |
| `0002_first_normal_form.sql` | 1NF: splits list cells, types price and quantity, keys each line (`staging.order_lines_1nf`, 248 rows) |
| `0003_second_normal_form.sql` | 2NF: moves order-level facts to their own table (`staging.orders_2nf`, `staging.order_lines_2nf`) |
| `0004_third_normal_form.sql` | 3NF: the final `categories`, `customers`, `products`, `orders` and `order_items` in `public` |

`npm run pg:migrate` applies pending files to step-05-dev, and `npm run pg:status` lists them. Each file runs once, in its own transaction, and is recorded in `schema_migrations` with a checksum.

## Where we started: the flat spreadsheet

One row per order line, with every customer and product fact typed again on every row:

| order_ref | order_date | customer_name | customer_email | customer_city | product_name | category | unit_price | quantity |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| SO-2025-0122 | 2025-12-27 | Cedar & Co | hello@cedarco.example | Islamabad | Desk Lamp; USB-C Cable | Lighting; Cables | 26.50; 9.50 | 1; 2 |

The three anomalies, shown with queries on step-05-dev (inside transactions that were rolled back):

- **Update anomaly.** Blue Harbor Cafe has one email but two cities (15 rows say Lahore, 9 say Islamabad), because their move was typed only on new orders. Amina Traders' city sits on 25 rows; updating only this quarter's 7 left the table answering both "Hyderabad" and "Karachi". One Office Chair line says "Seating", the other 9 say "Furniture".
- **Insert anomaly.** A new product can't be added before someone buys it: `null value in column "order_ref" violates not-null constraint`. The only way in is a fake sale, which made the customer count 12 instead of 11.
- **Delete anomaly.** Kestrel Studio and the Monitor Arm exist on one row, order SO-2025-0121. Deleting that cancelled order also deleted the only record of the customer's email and city and the product's price and category.

## First normal form (1NF)

**The rule.** Every cell holds one value, there are no lists or repeating groups in a cell, and every row is identified by a key made of real data.

**What broke it.** `product_name`, `category`, `unit_price` and `quantity` held lists in three rows ("Desk Lamp; USB-C Cable" with "26.50; 9.50"), so those columns had to be text and couldn't be summed or matched with `=`. And `line_id` numbered rows of the file, not lines of an order.

**The change.** `0002` splits each list with `unnest(...) WITH ORDINALITY`, walking the four lists side by side so the n-th product keeps the n-th price and quantity (a guard stops the migration if any row's lists have different lengths). Price becomes `numeric(10,2)`, quantity `integer`, and the key becomes `(org_id, order_ref, line_no)`. The 3 list rows became 2 + 3 + 2 = 7 rows: 244 − 3 + 7 = **248 lines**.

## Second normal form (2NF)

**The rule.** In 1NF, and every non-key column depends on the whole key, not on part of it.

**What broke it.** The 1NF key is `(org_id, order_ref, line_no)`, but `order_date`, `customer_name`, `customer_email` and `customer_city` depend on `(org_id, order_ref)` alone: every line of an order repeats the same date and customer. The line's own facts (`product_name`, `category`, `unit_price`, `quantity`) do depend on the whole key.

**The change.** `0003` moves the order-level facts to `staging.orders_2nf` (key `(org_id, order_ref)`, 124 rows) and keeps line facts in `staging.order_lines_2nf` (key `(org_id, order_ref, line_no)`, 248 rows), which points at its order with a foreign key. A guard first checks that every order's lines agree on the date and customer.

## Third normal form (3NF)

**The rule.** In 2NF, and no non-key column depends on another non-key column: each fact depends on the key, the whole key and nothing but the key.

**What broke it.**
- In `orders_2nf`, `customer_name` and `customer_city` depend on `customer_email`, not on the order (order → customer → city). That is how Blue Harbor got two cities.
- In `order_lines_2nf`, `category` depends on `product_name`, not on the line (line → product → category). That is how one Office Chair became "Seating".

**The change.** `0004` gives each thing its own table and points to it by key: `categories`, `customers`, `products`, `orders`, `order_items`. Where the spreadsheet disagreed with itself, a rule decided:

- a customer's name and city come from their most recent order (Blue Harbor Cafe is in Islamabad);
- a product's category is the one most of its lines use ("Furniture" 9 times beats "Seating" once, so "Seating" disappears);
- a product's list price is the price on its most recent sale (Desk Lamp: 26.50).

A guard at the end checks nothing was lost: 248 lines and **45,822.50** total revenue before and after.

Result: 4 categories, 11 customers, 13 products, 124 orders, 248 order items.

## The copy we keep on purpose: `order_items.unit_price`

A price looks like a product fact, so storing it on every line seems to break 3NF. But the price a customer **paid** is a fact about that sale, fixed on the day it happened. The Desk Lamp went from 24.00 to 26.50 on 1 July: if lines only pointed at `products.list_price`, every first-half sale would be repriced at 26.50 and last year's revenue would change whenever the catalog does. So `order_items.unit_price` keeps the price at the time of sale (24.00 and 26.50 both appear), and `products.list_price` is only today's price.

## The company in every key (lesson 19.7)

Every table has `org_id` (a `tenant_id` domain that only accepts company-ID characters), every primary key starts with it, and every foreign key includes it, for example `orders (org_id, customer_id) REFERENCES customers (org_id, customer_id)`. So Postgres itself refuses an order of company B that names company A's customer, even though customer 1 exists in A: the pair (B, 1) doesn't. IDs only need to be unique within a company.

Constraints:

- **NOT NULL** on every column.
- **CHECK**: quantity > 0, prices ≥ 0, line numbers > 0, a valid email shape, non-blank names, length limits, and the company-ID pattern.
- **UNIQUE**: `(org_id, email)` on customers, `(org_id, name)` on categories and products, and `(org_id, order_ref)` on orders.
- Deleting an order deletes its lines (`ON DELETE CASCADE`) but keeps the customer and products, so the delete anomaly is gone.

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers ||--o{ orders : "places"
    orders ||--|{ order_items : "contains"
    products ||--o{ order_items : "sold as"

    categories {
        tenant_id org_id PK
        integer category_id PK
        text name "UNIQUE (org_id, name)"
    }
    customers {
        tenant_id org_id PK
        integer customer_id PK
        text name
        text email "UNIQUE (org_id, email)"
        text city
    }
    products {
        tenant_id org_id PK, FK
        integer product_id PK
        text name "UNIQUE (org_id, name)"
        integer category_id FK
        numeric list_price "today's price, >= 0"
    }
    orders {
        tenant_id org_id PK, FK
        integer order_id PK
        text order_ref "UNIQUE (org_id, order_ref)"
        integer customer_id FK
        date ordered_on
    }
    order_items {
        tenant_id org_id PK, FK
        integer order_id PK, FK
        integer line_no PK
        integer product_id FK
        integer quantity "> 0"
        numeric unit_price "price paid, copy on purpose"
    }
```

## Seeing the data in your own company

The migrations load the sample data into the demo company `demo-stockroom`, which nobody signs in to. After signing in to this step's server (local or deployed), copy it into your own company:

1. Find your company's ID: `npx wrangler d1 execute learn-mcp-step-05-auth --local --command "SELECT id, name FROM organization"` (use `--remote` for the deployed server).
2. Run `npm run pg:seed -- --org <id>` (step-05-dev) or `npm run pg:seed:step -- --org <id>` (step-05). It copies the five tables and the flat spreadsheet in one transaction, and refuses to run twice for the same company.

## Testing in the clients

- **Claude (Claude Desktop):** added the step 05 server as a custom connector, created a new account (this step has its own sign-in database), seeded my company with `npm run pg:seed:step`, then asked for monthly revenue in 2025. It used `answer_business_question` and returned 12 months adding up to 45,822.50 from 124 orders. See `claude.png`. It also used `compare_designs` to show Blue Harbor Cafe with two cities in the old spreadsheet and one row in `customers`.
- **ChatGPT:** not tested in this step, because I don't have my own ChatGPT account yet (the step 04 test used a borrowed account). I will test it when I have one.

## Project defence

Video: optional per instructor, not recorded.

## Practice questions

Practice: not attempted yet (optional, not part of the submission checklist).

## Reflection

- **What I learned:** How to turn a messy spreadsheet into clean tables with 1NF, 2NF and 3NF, and why every key includes the company ID so one company can never see or point at another company's data.
- **What was hard and how I got past it:** Setting up Neon was new for me: my account was made through Vercel, so I could not create a new project and used branches in my existing project instead. I also had to remember to turn off branch expiry and keep connection strings out of chat.
- **What I will learn next on my own:** I want to practise reading SQL joins and GROUP BY queries myself, and understand row-level security in step 6.