-- 0009: search by meaning with pgvector (book lessons 19.13 to 19.16).
--
-- Three things:
--   1. the vector extension, so Postgres can store embeddings and measure how
--      close two of them are (cosine distance, written <=>);
--   2. policy_documents and policy_passages: each company's sales policies,
--      split into ONE PASSAGE PER RULE, each with its line number, so every
--      answer can cite exactly where it came from;
--   3. a plain-sentence description for each product, and a column for its
--      embedding, so find_products can search the catalog by meaning.
--
-- This file runs on every database (the shared one, each dedicated company's
-- own, every test run's), so each database gets the extension and the tables.
-- A dedicated company's passages therefore live only in its own database.

-- ---------------------------------------------------------------------------
-- 1. The extension
-- ---------------------------------------------------------------------------
-- Installed per database. On Neon the owner (neondb_owner) may create it; the
-- Worker's role (sales_app) only uses the vector type and its operators.
CREATE EXTENSION IF NOT EXISTS vector;

-- ---------------------------------------------------------------------------
-- 2. Policies, one passage per rule
-- ---------------------------------------------------------------------------
-- The company is in every key (book lesson 19.7): both primary keys start with
-- org_id, and a passage points at its document by (org_id, document_id), so a
-- passage can never belong to another company's document.

CREATE TABLE public.policy_documents (
  org_id      public.tenant_id NOT NULL,
  -- A short stable name the passages and citations use, such as 'discounts'.
  document_id text        NOT NULL CHECK (document_id ~ '^[a-z0-9-]{1,40}$'),
  title       text        NOT NULL CHECK (btrim(title) <> '' AND length(title) <= 120),
  -- Goes up by one each time an admin replaces the document.
  version     integer     NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE public.policy_passages (
  org_id          public.tenant_id NOT NULL,
  document_id     text         NOT NULL,
  -- The line in the document where this rule is, counting the title, the
  -- owner's line and blank lines, so "Discounts, line 6" points at a real line.
  line            integer      NOT NULL CHECK (line > 0),
  -- One rule. Short on purpose: a whole document as one passage makes every
  -- citation point at its first line (lesson 19.16).
  content         text         NOT NULL CHECK (btrim(content) <> '' AND length(content) <= 1000),
  -- bge-m3 makes 1,024 numbers. The type is fixed to that length, so a vector
  -- from a model with another length is refused, never stored.
  embedding       vector(1024) NOT NULL,
  -- Which model made this embedding. A question embedded by one model can't be
  -- compared with passages embedded by another, so the search reads only rows
  -- of its own model, and says "run npm run embed" if there are none.
  embedding_model text         NOT NULL CHECK (btrim(embedding_model) <> '' AND length(embedding_model) <= 100),
  PRIMARY KEY (org_id, document_id, line),
  -- Replacing or removing a document takes its passages with it.
  FOREIGN KEY (org_id, document_id) REFERENCES public.policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- The embedding sits in the SAME row as org_id (lesson 19.13): the search
-- filters by company first, then measures distance only among that company's
-- passages. At this size Postgres does that exactly with this index; a vector
-- (HNSW) index is a later decision, made with EXPLAIN.
CREATE INDEX policy_passages_company_model_idx ON public.policy_passages (org_id, embedding_model);

COMMENT ON TABLE public.policy_documents IS 'Each company''s sales policy documents. The rules themselves are in policy_passages.';
COMMENT ON TABLE public.policy_passages IS 'One rule per row, with its document and line for citations, and its embedding for search by meaning.';
COMMENT ON COLUMN public.policy_passages.embedding_model IS 'The model that made the embedding. Searches compare only embeddings from the same model.';

-- ---------------------------------------------------------------------------
-- 3. Product descriptions
-- ---------------------------------------------------------------------------
-- Nullable: a product someone adds later may have no description yet, and a
-- description has no embedding until `npm run embed` makes one.
ALTER TABLE public.products
  ADD COLUMN description           text CHECK (description IS NULL OR (btrim(description) <> '' AND length(description) <= 300)),
  ADD COLUMN description_embedding vector(1024),
  ADD COLUMN description_model     text CHECK (description_model IS NULL OR (btrim(description_model) <> '' AND length(description_model) <= 100)),
  -- An embedding always says which model made it, and a model name means
  -- there is an embedding.
  ADD CONSTRAINT products_embedding_has_model CHECK ((description_embedding IS NULL) = (description_model IS NULL));

COMMENT ON COLUMN public.products.description IS 'One plain sentence about the product, searched by meaning through description_embedding.';

-- One plain sentence per sample product, for the demo company. seedCompany
-- (db/seed.ts) copies them into each new company with the rest of the demo
-- data. Row-level security: set the company first, as 0006 asks.
SELECT set_config('app.tenant_id', 'demo-stockroom', true);

UPDATE public.products AS p
SET description = d.description
FROM (VALUES
  ('Desk Lamp',        'An adjustable desk lamp with a warm LED light for reading and close work at a desk.'),
  ('LED Bulb 4-pack',  'Four energy-saving LED light bulbs with a standard screw fitting, for ceiling and table lamps.'),
  ('Floor Lamp',       'A tall standing lamp that lights up a corner of a room, a reading chair or a waiting area.'),
  ('USB-C Cable',      'A one-metre cable for charging phones and laptops and moving data between USB-C devices.'),
  ('HDMI Cable',       'A two-metre cable that connects a laptop or computer to a monitor, TV or projector.'),
  ('Extension Lead',   'A four-socket power strip with a long lead, for plugging in several devices far from the wall.'),
  ('Office Chair',     'A padded swivel chair with adjustable height and back support, for long hours at a desk.'),
  ('Standing Desk',    'A desk whose height can be raised and lowered, so people can work sitting or standing.'),
  ('Bookshelf',        'A five-shelf wooden bookcase for storing books, files and binders in an office or classroom.'),
  ('Notebook A5',      'A small lined paper notebook for notes, lists and meeting minutes.'),
  ('Gel Pens 10-pack', 'Ten smooth-writing gel ink pens in assorted colours, for writing and marking up documents.'),
  ('Desk Organizer',   'A tray with compartments that keeps pens, clips, sticky notes and small items tidy on a desk.'),
  ('Monitor Arm',      'A clamp-on arm that holds a computer screen above the desk at the right height and angle.')
) AS d (name, description)
WHERE p.org_id = 'demo-stockroom' AND p.name = d.name;

-- Guard: every demo product must now have a description. A product renamed in
-- an earlier migration would otherwise be skipped silently.
DO $$
DECLARE
  missing integer;
BEGIN
  SELECT count(*) INTO missing FROM public.products WHERE org_id = 'demo-stockroom' AND description IS NULL;
  IF missing > 0 THEN
    RAISE EXCEPTION '% demo product(s) have no description: add a sentence for each to this migration', missing;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Row-level security, exactly as 0006
-- ---------------------------------------------------------------------------
-- products already has its policy (0006). The two new tables get the same one:
-- ENABLE and FORCE, one policy for every role, USING for the rows a query may
-- see and WITH CHECK for the rows it may write, both only the company set for
-- this transaction. No company set means no rows: it fails closed.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.policy_documents', 'public.policy_passages']
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      $p$CREATE POLICY tenant_isolation ON %s
           AS PERMISSIVE FOR ALL TO PUBLIC
           USING (org_id = current_setting('app.tenant_id', true))
           WITH CHECK (org_id = current_setting('app.tenant_id', true))$p$,
      t);
    -- TRUNCATE ignores policies (it empties every company's rows), so no one keeps it.
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, sales_app, %I', t, current_user);
  END LOOP;
END $$;

-- Least privilege (0005): the search tools only read. add_policy_document,
-- which writes, gets its INSERT and DELETE rights in its own migration.
GRANT SELECT ON public.policy_documents, public.policy_passages TO sales_app;
