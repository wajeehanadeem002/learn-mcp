-- 0010: the write rights add_policy_document needs, and no more.
--
-- 0009 let the Worker's role (sales_app) only READ the policy tables. The
-- admin-only add_policy_document tool replaces a document in one transaction:
--
--   policy_documents   insert a new document, or bump the version and title
--                      of an existing one (INSERT ... ON CONFLICT DO UPDATE),
--                      and lock its row first (SELECT ... FOR UPDATE) so two
--                      admins replacing the same document take turns;
--   policy_passages    delete the old version's passages, insert the new ones.
--
-- What it still can't do: delete a document, change a document's company or
-- id, or change a passage in place (a new version replaces them all). UPDATE
-- on policy_documents is granted on four columns only, so even a bug in the
-- tool can't move a document to another company. Row-level security (0009)
-- still decides WHICH rows: only the company set for the transaction.
--
-- A separate migration from 0009 on purpose (least privilege, 0005): the
-- search tools shipped read-only, and the right to write came with the one
-- tool that needs it, where a reviewer can see both together.

-- Who last replaced the document, for the audit trail, like company_settings.
-- NULL when npm run embed loaded it (the owner, from the builder's machine).
ALTER TABLE public.policy_documents ADD COLUMN updated_by text;

GRANT INSERT ON public.policy_documents TO sales_app;
GRANT UPDATE (title, version, updated_at, updated_by) ON public.policy_documents TO sales_app;
GRANT INSERT, DELETE ON public.policy_passages TO sales_app;
