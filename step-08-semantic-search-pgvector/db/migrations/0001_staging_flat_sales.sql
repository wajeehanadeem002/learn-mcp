-- 0001: the messy spreadsheet, loaded as it arrives.
--
-- Stockroom's demo customer kept a year of sales (2025) in one spreadsheet:
-- one row per order line, with the customer's name, email and city and the
-- product's name, category and price typed again on every row. This migration
-- loads it unchanged into the staging schema, so the next migrations can
-- normalize it (1NF, 2NF, 3NF) and we can show the problems it causes.
--
-- Every value is generated deterministically (no random()), so the tests can
-- check exact counts and totals. The rows written by hand at the end plant the
-- problems a real spreadsheet has.

-- A schema is a folder for tables. Raw imports live in "staging", apart from
-- the clean tables the tools will read.
CREATE SCHEMA staging;

CREATE TABLE staging.flat_sales (
  -- The spreadsheet's row number. It identifies a row of the FILE, not a fact
  -- about the business, which is part of why this design causes trouble.
  line_id        integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- The company (tenant) the data belongs to: the demo company for now.
  org_id         text NOT NULL,
  order_ref      text NOT NULL,
  order_date     date NOT NULL,
  -- Customer facts, repeated on every line of every order they place.
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  -- Product facts, repeated on every line that sells the product. A few cells
  -- hold several products ("Desk Lamp; USB-C Cable"), so these columns, and
  -- the price and quantity next to them, have to be text: a numeric column
  -- can't hold "26.50; 9.50". That is the first sign the table breaks 1NF.
  product_name   text NOT NULL,
  category       text NOT NULL,
  unit_price     text NOT NULL,
  quantity       text NOT NULL
);

COMMENT ON TABLE staging.flat_sales IS
  'The demo company''s 2025 sales spreadsheet, loaded as is: one row per order line, customer and product facts repeated on every row. Source for the normalization migrations; tools read the normalized tables.';

-- 120 orders, one every three days through 2025, each with 1 to 3 lines:
-- 240 lines in all.
WITH customers (customer_no, name, email, city) AS (
  VALUES
    (1,  'Amina Traders',             'orders@aminatraders.example',   'Karachi'),
    (2,  'Blue Harbor Cafe',          'buying@blueharbor.example',     'Lahore'),
    (3,  'Cedar & Co',                'hello@cedarco.example',         'Islamabad'),
    (4,  'Delta Print Shop',          'ops@deltaprint.example',        'Karachi'),
    (5,  'Evergreen School Supplies', 'accounts@evergreen.example',    'Faisalabad'),
    (6,  'Falcon Logistics',          'admin@falconlogistics.example', 'Rawalpindi'),
    (7,  'Greenleaf Clinic',          'supplies@greenleaf.example',    'Lahore'),
    (8,  'Horizon Co-working',        'desk@horizoncowork.example',    'Islamabad'),
    (9,  'Indus Books',               'store@indusbooks.example',      'Multan'),
    (10, 'Jasmine Interiors',         'studio@jasmine.example',        'Peshawar')
),
products (product_no, name, category, price) AS (
  VALUES
    (1,  'Desk Lamp',          'Lighting',   24.00),
    (2,  'LED Bulb 4-pack',    'Lighting',   12.50),
    (3,  'Floor Lamp',         'Lighting',   79.00),
    (4,  'USB-C Cable',        'Cables',      9.50),
    (5,  'HDMI Cable',         'Cables',     14.00),
    (6,  'Extension Lead',     'Cables',     18.00),
    (7,  'Office Chair',       'Furniture', 149.00),
    (8,  'Standing Desk',      'Furniture', 389.00),
    (9,  'Bookshelf',          'Furniture',  95.00),
    (10, 'Notebook A5',        'Stationery',  3.75),
    (11, 'Gel Pens 10-pack',   'Stationery',  6.20),
    (12, 'Desk Organizer',     'Stationery', 21.00)
),
orders AS (
  SELECT n,
         DATE '2025-01-01' + (n - 1) * 3 AS order_date,
         -- 7 and 10 share no factor, so this cycles through all ten customers.
         (n * 7) % 10 + 1 AS customer_no
  FROM generate_series(1, 120) AS n
),
lines AS (
  SELECT o.n, o.order_date, o.customer_no, k,
         (o.n * 5 + k * 3) % 12 + 1 AS product_no,
         (o.n + k) % 4 + 1 AS quantity
  FROM orders AS o
  CROSS JOIN LATERAL generate_series(1, 1 + o.n % 3) AS k
)
INSERT INTO staging.flat_sales
  (org_id, order_ref, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity)
SELECT 'demo-stockroom',
       'SO-2025-' || lpad(l.n::text, 4, '0'),
       l.order_date,
       c.name,
       c.email,
       -- Blue Harbor Cafe moved to Islamabad in September. Only the orders
       -- typed after the move say so: the older rows still say Lahore.
       CASE WHEN c.customer_no = 2 AND l.order_date >= DATE '2025-09-01' THEN 'Islamabad' ELSE c.city END,
       p.name,
       p.category,
       -- The Desk Lamp's price went up on 1 July. The price at the time of
       -- sale is a real fact about each line, unlike the city above.
       to_char(CASE WHEN p.product_no = 1 AND l.order_date >= DATE '2025-07-01' THEN 26.50 ELSE p.price END, 'FM9990.00'),
       l.quantity::text
FROM lines AS l
JOIN customers AS c USING (customer_no)
JOIN products AS p USING (product_no)
ORDER BY l.n, l.k;

-- Rows typed by hand, the way a busy person fills a spreadsheet.
INSERT INTO staging.flat_sales
  (org_id, order_ref, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity)
VALUES
  -- A one-off customer buying a product nobody else bought. If this order is
  -- ever deleted, the only record of both goes with it.
  ('demo-stockroom', 'SO-2025-0121', DATE '2025-04-15', 'Kestrel Studio', 'hello@kestrelstudio.example', 'Quetta',
   'Monitor Arm', 'Furniture', '59.00', '1'),
  -- Several products squeezed into one row: lists inside cells.
  ('demo-stockroom', 'SO-2025-0122', DATE '2025-12-27', 'Cedar & Co', 'hello@cedarco.example', 'Islamabad',
   'Desk Lamp; USB-C Cable', 'Lighting; Cables', '26.50; 9.50', '1; 2'),
  ('demo-stockroom', 'SO-2025-0123', DATE '2025-12-28', 'Horizon Co-working', 'desk@horizoncowork.example', 'Islamabad',
   'Notebook A5; Gel Pens 10-pack; Desk Organizer', 'Stationery; Stationery; Stationery', '3.75; 6.20; 21.00', '10; 5; 2'),
  ('demo-stockroom', 'SO-2025-0124', DATE '2025-12-29', 'Amina Traders', 'orders@aminatraders.example', 'Karachi',
   'HDMI Cable; Extension Lead', 'Cables; Cables', '14.00; 18.00', '3; 1');

-- Someone typed a different category for one Office Chair sale in October.
-- Nothing in this design stops it.
UPDATE staging.flat_sales
SET category = 'Seating'
WHERE line_id = (
  SELECT min(line_id) FROM staging.flat_sales
  WHERE product_name = 'Office Chair' AND order_date >= DATE '2025-10-01'
);
