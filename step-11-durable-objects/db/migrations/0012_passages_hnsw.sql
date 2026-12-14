-- 0012: an HNSW vector index on policy passages.
--
-- At this step's size (a few dozen passages a company) Postgres doesn't need
-- it: npm run explain:search shows each company's search reading its own rows
-- through the (org_id, ...) indexes and sorting them by distance, exactly, in
-- well under a millisecond. The index matters once one database holds tens of
-- thousands of passages for one company, where reading and sorting every
-- vector costs tens of milliseconds and grows with every document added.
--
-- HNSW (hierarchical navigable small world) is a graph of neighbours that the
-- search walks from the top down, so it reads a few hundred vectors instead of
-- all of them. It is approximate: it may miss a neighbour an exact scan finds,
-- which the retrieval question set would show (book lesson 19.13).
--   m = 16               links per vector (pgvector's default): more is more
--                        accurate, bigger and slower to build
--   ef_construction = 64 candidates kept while building (the default)
--
-- vector_cosine_ops: the index serves ORDER BY embedding <=> question, the
-- cosine distance the search uses. An index built for another operator is
-- never used.
--
-- The index holds every company's passages together. A search for one company
-- walks it and drops other companies' rows, so src/sales/policies.ts turns on
-- hnsw.iterative_scan for its transaction: without it, the 40 candidates the
-- walk keeps (hnsw.ef_search) could all belong to other companies and the
-- search would come back short. Row-level security and the query's own
-- org_id filter still apply to every row the index returns.
--
-- No CONCURRENTLY: the migration runner works inside a transaction, and these
-- tables are small. On a large live table, build it CONCURRENTLY, outside one.

CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw
  ON public.policy_passages
  USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

COMMENT ON INDEX public.policy_passages_embedding_hnsw IS
  'Approximate nearest neighbours by cosine distance. Used at tens of thousands of passages; small companies are searched exactly.';
