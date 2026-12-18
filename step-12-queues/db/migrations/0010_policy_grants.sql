-- Migration 0010: Connector grants for the pgvector tables created in 0006.
-- policy_documents and policy_passages were created without grants for the
-- least-privilege `stockroom_connector` role, so step 8's live search tools
-- failed with "permission denied for table policy_documents". Grant DML only
-- (never TRUNCATE or DDL); RLS policies from 0006 still scope every row to the
-- caller's company.
-- Idempotent, so it is safe to re-run against a database that already has it.

REVOKE TRUNCATE ON TABLE public.policy_documents, public.policy_passages FROM PUBLIC, stockroom_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.policy_documents, public.policy_passages TO stockroom_connector;
