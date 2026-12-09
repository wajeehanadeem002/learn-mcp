-- 0007: the tenants table, which tells the tenant router where each company's
-- data lives (TENANCY.md, section 4).
--
--   tier              'shared'    the shared tables in this database, behind row-level security
--                     'dedicated' a database of its own, reached through its own Hyperdrive config
--   database_binding  for a dedicated company, the name of the Worker's Hyperdrive binding
--                     for its database (e.g. HYPERDRIVE_ENTERPRISE); NULL for shared
--
-- A company with NO row here is on the shared tier: every company starts
-- there (book lesson 19.7), and only an operator moves one out, with
-- `npm run tenant:set-tier`. Tools never read this table; only the router does
-- (src/tenant/router.ts), once per request.
--
-- This table is a company's row like any other, so it gets the same
-- row-level security as 0006: the Worker, as sales_app, can read only the row
-- of the company set for its transaction, and can't write any. It lives in the
-- shared database; every database runs every migration, so a dedicated
-- database has an empty copy, which nothing reads.

CREATE TABLE public.tenants (
  org_id           public.tenant_id PRIMARY KEY,
  tier             text NOT NULL CHECK (tier IN ('shared', 'dedicated')),
  database_binding text,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  -- A shared company names no database; a dedicated one must name a Hyperdrive
  -- binding, and only a name of that shape, so a typo can't route anywhere else.
  CONSTRAINT tenants_binding_matches_tier CHECK (
    (tier = 'shared' AND database_binding IS NULL)
    OR (tier = 'dedicated' AND database_binding ~ '^HYPERDRIVE_[A-Z0-9_]{1,50}$')
  )
);

COMMENT ON TABLE public.tenants IS
  'Where each company''s data lives. No row means the shared tier. Read only by the tenant router.';

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.tenants
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The router reads; only the owner's script writes.
GRANT SELECT ON public.tenants TO sales_app;

DO $$
BEGIN
  EXECUTE format('REVOKE TRUNCATE ON public.tenants FROM PUBLIC, sales_app, %I', current_user);
END $$;
