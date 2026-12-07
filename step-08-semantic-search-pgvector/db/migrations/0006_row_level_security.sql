-- 0006: row-level security on every table that holds a company's rows.
--
-- Until now, each query kept to one company because its WHERE clause said
-- org_id = $1. One forgotten filter would show every company's rows. From
-- here, Postgres itself also refuses: a query sees, and may write, only the
-- rows of the company set for its transaction (book lessons 19.8 and 19.9).
--
-- The company comes from forTenant (src/db/client.ts), which runs
--   SELECT set_config('app.tenant_id', <the company from the verified token>, true)
-- at the start of every transaction. `true` makes it last for that
-- transaction only, so a pooled connection never carries it to the next one.
--
-- For each table:
--   ENABLE  turns the policies on.
--   FORCE   applies them to the table's owner too. Without it the owner, who
--           runs migrations and seeds, would skip them silently.
--   POLICY  one policy, for every role (TO PUBLIC, not only sales_app):
--           USING       which existing rows a query may see, update or delete;
--           WITH CHECK  which rows it may insert, or change a row into.
--           current_setting('app.tenant_id', true) is NULL when no company is
--           set, and org_id = NULL is never true, so a query with no company
--           sees no rows and can write none: it fails closed.
--
-- Two things row-level security does NOT stop, closed here too:
--   TRUNCATE ignores policies (it empties the whole table, every company), so
--   neither the Worker's role nor the owner keeps that right.
--   A role with BYPASSRLS skips every policy. sales_app has NOBYPASSRLS
--   (0005, and test/db.test.ts). Neon gives the owner, neondb_owner,
--   BYPASSRLS, which it can't drop itself: so FORCE doesn't bind the owner in
--   practice, and the owner's scripts set the company anyway (db/seed.ts), so
--   they stay right if that ever changes.
--
-- A later migration that reads or writes company rows must set the company
-- the same way first:  SELECT set_config('app.tenant_id', '<org id>', true);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.categories',
    'public.customers',
    'public.products',
    'public.orders',
    'public.order_items',
    'staging.flat_sales',
    'staging.order_lines_1nf',
    'staging.orders_2nf',
    'staging.order_lines_2nf'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      $p$CREATE POLICY tenant_isolation ON %s
           AS PERMISSIVE FOR ALL TO PUBLIC
           USING (org_id = current_setting('app.tenant_id', true))
           WITH CHECK (org_id = current_setting('app.tenant_id', true))$p$,
      t);
    -- No TRUNCATE for anyone: not the Worker, not the owner, not PUBLIC.
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, sales_app, %I', t, current_user);
  END LOOP;
END $$;
