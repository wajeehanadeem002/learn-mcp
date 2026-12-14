-- 0008: per-company settings (step 7, instruction 5).
--
--   currency                  ISO 4217 code the company reports in, e.g. USD, PKR, EUR
--   fiscal_year_start_month   1 (January) to 12 (December)
--   sales_threshold           the order total the company counts as a large sale, 0 or more
--
-- Neon is the source of truth; the Worker caches a company's row in Workers KV
-- under org:<orgId>:settings and deletes that key on every update. A company
-- with NO row here uses the defaults in src/company/settings.ts.
--
-- Same row-level security as every company table (0006): the Worker, as
-- sales_app, reads and writes only the row of the company set for its
-- transaction. The tool checks the admin role before writing; the database
-- makes sure the write can only ever be for that company.

CREATE TABLE public.company_settings (
  org_id                  public.tenant_id PRIMARY KEY,
  currency                text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month integer NOT NULL CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold         numeric(12, 2) NOT NULL CHECK (sales_threshold >= 0),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  -- The user ID of the admin who last changed them, for the audit trail.
  updated_by              text NOT NULL
);

COMMENT ON TABLE public.company_settings IS
  'Per-company settings. No row means the defaults. Cached in Workers KV; the cache is cleared on update.';

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_settings
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Read and upsert; never DELETE or TRUNCATE.
GRANT SELECT, INSERT, UPDATE ON public.company_settings TO sales_app;

DO $$
BEGIN
  EXECUTE format('REVOKE TRUNCATE ON public.company_settings FROM PUBLIC, sales_app, %I', current_user);
END $$;
