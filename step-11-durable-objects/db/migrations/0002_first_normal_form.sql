-- 0002: first normal form (1NF).
--
-- The rule: every cell holds ONE value, there are no repeating groups or lists
-- inside a cell, and every row can be told apart by a key made of real data.
--
-- What breaks it in staging.flat_sales:
--   product_name, category, unit_price and quantity: three rows hold lists,
--   such as product_name = 'Desk Lamp; USB-C Cable' with unit_price =
--   '26.50; 9.50'. You can't sum the price column, count products, or look up
--   'USB-C Cable' with "=", and the columns had to be text to hold the lists.
--   line_id: it numbers rows of the FILE. Nothing in the business data says
--   which line of which order a row is.
--
-- The fix: split each list into one row per product, keeping the four lists
-- in step (the 2nd product goes with the 2nd price and the 2nd quantity),
-- give price and quantity real types, and key each line by the order it
-- belongs to plus its position in that order: (org_id, order_ref, line_no).
-- 3 list rows become 7 single-product rows: 244 - 3 + 7 = 248 lines.

-- Guard: every list row must have the same number of items in all four
-- columns, or splitting them would pair a product with the wrong price.
DO $$
DECLARE
  misaligned integer;
BEGIN
  SELECT count(*) INTO misaligned
  FROM staging.flat_sales
  WHERE cardinality(string_to_array(product_name, '; ')) <> cardinality(string_to_array(category, '; '))
     OR cardinality(string_to_array(product_name, '; ')) <> cardinality(string_to_array(unit_price, '; '))
     OR cardinality(string_to_array(product_name, '; ')) <> cardinality(string_to_array(quantity, '; '));
  IF misaligned > 0 THEN
    RAISE EXCEPTION '% row(s) in staging.flat_sales list a different number of products, categories, prices and quantities', misaligned;
  END IF;
END $$;

CREATE TABLE staging.order_lines_1nf (
  org_id         text          NOT NULL,
  order_ref      text          NOT NULL,
  -- The line's position within its order: 1, 2, 3...
  line_no        integer       NOT NULL CHECK (line_no > 0),
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  product_name   text          NOT NULL,
  category       text          NOT NULL,
  -- Single values now, so they can have their real types.
  unit_price     numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity       integer       NOT NULL CHECK (quantity > 0),
  -- A key made of business data: which company, which order, which line.
  PRIMARY KEY (org_id, order_ref, line_no)
);

COMMENT ON TABLE staging.order_lines_1nf IS
  '1NF: flat_sales with one product per row (lists split), typed price and quantity, keyed by (org_id, order_ref, line_no). Still repeats customer and product facts.';

INSERT INTO staging.order_lines_1nf
  (org_id, order_ref, line_no, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity)
SELECT f.org_id,
       f.order_ref,
       -- Number the lines of each order in spreadsheet order, and within a
       -- list cell in the order the products were listed.
       row_number() OVER (PARTITION BY f.org_id, f.order_ref ORDER BY f.line_id, item.position)::integer,
       f.order_date,
       f.customer_name,
       f.customer_email,
       f.customer_city,
       item.product_name,
       item.category,
       item.unit_price::numeric(10,2),
       item.quantity::integer
FROM staging.flat_sales AS f
-- unnest with several arrays walks them side by side, so item n takes the
-- n-th product, category, price and quantity. A row with no list is a list of
-- one, so it comes out unchanged.
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, '; '),
  string_to_array(f.category, '; '),
  string_to_array(f.unit_price, '; '),
  string_to_array(f.quantity, '; ')
) WITH ORDINALITY AS item (product_name, category, unit_price, quantity, position);
