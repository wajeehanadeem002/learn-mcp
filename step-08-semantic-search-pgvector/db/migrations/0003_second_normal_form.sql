-- 0003: second normal form (2NF).
--
-- The rule: the table is in 1NF, and every non-key column depends on the
-- WHOLE key, not on part of it. (Only a table with a key of several columns
-- can break 2NF.)
--
-- What breaks it in staging.order_lines_1nf, whose key is
-- (org_id, order_ref, line_no):
--   order_date, customer_name, customer_email and customer_city depend on
--   (org_id, order_ref) alone. Every line of an order repeats the same date
--   and customer, and line_no has nothing to do with them. That is a partial
--   dependency: the 3 lines of an order store the same date 3 times, and
--   nothing stops them from disagreeing.
-- The line's own facts (product_name, category, unit_price, quantity) do
-- depend on the whole key: they describe that one line.
--
-- The fix: move the order-level facts to a table keyed by the order, and keep
-- the line-level facts in a table keyed by the order plus the line number,
-- pointing at its order with a foreign key.

-- Guard: every order must already have one date and one customer on all of
-- its lines, or picking one per order would silently drop data.
DO $$
DECLARE
  inconsistent integer;
BEGIN
  SELECT count(*) INTO inconsistent
  FROM (
    SELECT org_id, order_ref
    FROM staging.order_lines_1nf
    GROUP BY org_id, order_ref
    HAVING count(DISTINCT (order_date, customer_name, customer_email, customer_city)) > 1
  ) AS conflicts;
  IF inconsistent > 0 THEN
    RAISE EXCEPTION '% order(s) have lines that disagree on the date or customer', inconsistent;
  END IF;
END $$;

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_ref      text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_ref)
);

CREATE TABLE staging.order_lines_2nf (
  org_id       text          NOT NULL,
  order_ref    text          NOT NULL,
  line_no      integer       NOT NULL CHECK (line_no > 0),
  product_name text          NOT NULL,
  category     text          NOT NULL,
  unit_price   numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity     integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_ref, line_no),
  -- Every line belongs to an order that exists, in the same company.
  FOREIGN KEY (org_id, order_ref) REFERENCES staging.orders_2nf (org_id, order_ref)
);

COMMENT ON TABLE staging.orders_2nf IS
  '2NF: one row per order (the facts that depended on only part of the 1NF key). Still repeats each customer''s name and city on every order.';
COMMENT ON TABLE staging.order_lines_2nf IS
  '2NF: one row per order line, facts that depend on the whole key. Still repeats each product''s category on every line.';

INSERT INTO staging.orders_2nf (org_id, order_ref, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT org_id, order_ref, order_date, customer_name, customer_email, customer_city
FROM staging.order_lines_1nf;

INSERT INTO staging.order_lines_2nf (org_id, order_ref, line_no, product_name, category, unit_price, quantity)
SELECT org_id, order_ref, line_no, product_name, category, unit_price, quantity
FROM staging.order_lines_1nf;
