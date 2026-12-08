-- 0005: the connector role, sales_app, that the Worker logs in as.
--
-- Two roles from now on (book lesson 19.8):
--   the owner (neondb_owner)  runs these migrations and the seed scripts, from
--                             a git-ignored .env.step-06* file on your machine
--   sales_app                 the only role the Worker uses, through Hyperdrive:
--                             it reads and writes business rows, and nothing else
--
-- Why it's made HERE, in SQL, and not in the Neon console: a role made in the
-- console or the API joins neon_superuser and gets BYPASSRLS, which skips every
-- row-level security policy. A role made with CREATE ROLE gets only what we
-- grant it below.
--
-- Roles belong to the whole branch, not one database, and this file runs on
-- every database on it (dev, each test run's database, production). So the
-- role is created only if it's missing, and its attributes are set again every
-- time, so a role someone changed by hand is put back.
--
-- No password here: it would end up in git. Set it once per branch, by hand,
-- in the Neon SQL editor:  ALTER ROLE sales_app WITH PASSWORD '...';

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'sales_app') THEN
    CREATE ROLE sales_app LOGIN;
  END IF;
END $$;

-- NOSUPERUSER isn't listed: only a superuser may name that attribute, even to
-- turn it off, and the owner isn't one. A role made by a non-superuser can't
-- be a superuser anyway; test/db.test.ts checks rolsuper is false.
ALTER ROLE sales_app LOGIN NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;

-- The database's name differs per branch and per test run, so build it.
DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO sales_app', current_database());
END $$;

GRANT USAGE ON SCHEMA public, staging TO sales_app;

-- Least privilege: exactly what the tools need, table by table. Reading every
-- business table; writing only what create_order inserts. No UPDATE, DELETE or
-- TRUNCATE anywhere, no CREATE in any schema, and no access to
-- schema_migrations. A later tool that needs more gets it in its own migration.
GRANT SELECT ON public.categories, public.customers, public.products, public.orders, public.order_items TO sales_app;
GRANT INSERT ON public.orders, public.order_items TO sales_app;

-- compare_designs reads the flat spreadsheet. The other staging tables are
-- only steps on the way to 3NF, so the Worker gets nothing on them.
GRANT SELECT ON staging.flat_sales TO sales_app;
