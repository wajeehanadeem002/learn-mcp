-- 0011: a product code (SKU) for each product.
--
-- Salespeople and customers name products by code: "do we still have
-- CBL-HDMI-2M?". A code carries almost no meaning, so a search by meaning
-- can't find it (book lesson 19.14); a search by words matches it exactly.
-- This gives the catalog codes, so the retrieval question set can measure
-- whether search by words beside search by meaning helps (npm run eval:retrieval).
--
-- Nullable: a product someone adds later may not have a code yet. When it has
-- one, it is unique within its company (the company is in the key, as always),
-- and written in capitals, digits and hyphens, so a search matches it however
-- the user types it.

ALTER TABLE public.products
  ADD COLUMN sku text CHECK (sku IS NULL OR sku ~ '^[A-Z0-9]+(-[A-Z0-9]+)*$' AND length(sku) <= 20),
  ADD CONSTRAINT products_sku_unique UNIQUE (org_id, sku);

COMMENT ON COLUMN public.products.sku IS 'The product code (SKU), unique within the company. Found by search by words, not by meaning.';

-- A code for each sample product, for the demo company; seedCompany copies
-- them into each new company. Row-level security: set the company first.
SELECT set_config('app.tenant_id', 'demo-stockroom', true);

UPDATE public.products AS p
SET sku = d.sku
FROM (VALUES
  ('Desk Lamp',        'LMP-DSK-01'),
  ('LED Bulb 4-pack',  'LMP-BLB-04'),
  ('Floor Lamp',       'LMP-FLR-02'),
  ('USB-C Cable',      'CBL-USBC-1M'),
  ('HDMI Cable',       'CBL-HDMI-2M'),
  ('Extension Lead',   'PWR-EXT-4S'),
  ('Office Chair',     'FRN-CHR-01'),
  ('Standing Desk',    'FRN-DSK-SD'),
  ('Bookshelf',        'FRN-SHF-05'),
  ('Notebook A5',      'STN-NB-A5'),
  ('Gel Pens 10-pack', 'STN-PEN-10'),
  ('Desk Organizer',   'STN-ORG-01'),
  ('Monitor Arm',      'ACC-MON-01')
) AS d (name, sku)
WHERE p.org_id = 'demo-stockroom' AND p.name = d.name;

-- Guard: every demo product must now have a code.
DO $$
DECLARE
  missing integer;
BEGIN
  SELECT count(*) INTO missing FROM public.products WHERE org_id = 'demo-stockroom' AND sku IS NULL;
  IF missing > 0 THEN
    RAISE EXCEPTION '% demo product(s) have no sku: add a code for each to this migration', missing;
  END IF;
END $$;
