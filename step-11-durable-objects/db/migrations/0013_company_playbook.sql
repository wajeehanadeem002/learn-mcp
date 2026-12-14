-- 0013: each company's playbook (step 10), the data behind its company-playbook skill.
--
--   monthly_sales_target   the revenue the company aims for each month, in its currency; NULL = not set
--   product_terms          the company's product and pricing terms, as the admin wrote them
--   sign_off_steps         who signs off a monthly review, in order, one short step per item
--
-- The server renders these into the company-playbook skill as QUOTED DATA under
-- a fixed heading (src/skills/playbook.ts), never as instructions: an admin
-- writes this text, and skill text steers the model. The limits below are the
-- database's copy of the tool's limits (update_company_playbook), so a bug in
-- the tool still can't store a playbook too large to serve.
--
-- Like company_settings (0008): Neon is the source of truth, the Worker caches
-- a company's row in Workers KV under org:<orgId>:playbook and deletes that key
-- on every update, and the same row-level security keeps each company to its own row.

CREATE TABLE public.company_playbooks (
  org_id               public.tenant_id PRIMARY KEY,
  monthly_sales_target numeric(12, 2) CHECK (monthly_sales_target >= 0),
  product_terms        text NOT NULL DEFAULT '' CHECK (char_length(product_terms) <= 1000),
  sign_off_steps       text[] NOT NULL DEFAULT '{}' CHECK (
                         cardinality(sign_off_steps) <= 8
                         AND array_position(sign_off_steps, NULL) IS NULL
                         AND char_length(array_to_string(sign_off_steps, '')) <= 8 * 200
                       ),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  -- The user ID of the admin who last changed it, for the audit trail.
  updated_by           text NOT NULL
);

COMMENT ON TABLE public.company_playbooks IS
  'Per-company playbook, served as the company-playbook skill. No row means no playbook. Cached in Workers KV; the cache is cleared on update.';

ALTER TABLE public.company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_playbooks
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Read and upsert; never DELETE or TRUNCATE.
GRANT SELECT, INSERT, UPDATE ON public.company_playbooks TO sales_app;

DO $$
BEGIN
  EXECUTE format('REVOKE TRUNCATE ON public.company_playbooks FROM PUBLIC, sales_app, %I', current_user);
END $$;
