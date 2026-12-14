-- 0014: which draft an order came from (step 11), so submitting a draft twice
-- can't create two orders.
--
-- A user's draft lives in their UserState Durable Object and has its own id.
-- submit_draft saves that id with the order. If the order is saved but the
-- reply is lost, the user tries again, and the id shows the order already exists.
--
--   NULL    the order wasn't made from a draft (create_order, the order form, seeds).
--           NULLs never count as equal, so any number of orders can have none.
--   UNIQUE  the database's own guarantee, if the code's check is ever wrong.
--           org_id comes first, like every key: an id used in one company
--           neither blocks nor reveals anything in another (book lesson 19.10).
--
-- No new grants or policies: sales_app's SELECT and INSERT on orders (0005) and
-- the table's row-level security (0006) already cover a new column.

ALTER TABLE public.orders
  ADD COLUMN draft_id uuid,
  ADD CONSTRAINT orders_org_id_draft_id_key UNIQUE (org_id, draft_id);

COMMENT ON COLUMN public.orders.draft_id IS
  'The draft this order was submitted from, or NULL. Unique in the company, so a draft becomes at most one order.';
