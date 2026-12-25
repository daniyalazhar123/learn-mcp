-- 0015: Company-scoped audit log for destructive/write tool actions.
-- Records who did what, when, and outcome; never stores secrets, tokens, or full personal data.

CREATE TABLE IF NOT EXISTS public.audit_log (
  audit_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      UUID NOT NULL,
  actor_user_id TEXT NOT NULL,
  actor_role  TEXT NOT NULL,
  tool_name   TEXT NOT NULL,
  action      TEXT NOT NULL,
  outcome     TEXT NOT NULL,
  target_summary TEXT,
  request_id  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_audit_log_org_created
  ON public.audit_log (org_id, created_at DESC);

ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_log FORCE ROW LEVEL SECURITY;
REVOKE TRUNCATE ON TABLE public.audit_log FROM PUBLIC, stockroom_connector;
GRANT SELECT, INSERT ON public.audit_log TO stockroom_connector;

DROP POLICY IF EXISTS audit_log_tenant_select ON public.audit_log;
CREATE POLICY audit_log_tenant_select
  ON public.audit_log FOR SELECT TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true)::uuid);

DROP POLICY IF EXISTS audit_log_tenant_insert ON public.audit_log;
CREATE POLICY audit_log_tenant_insert
  ON public.audit_log FOR INSERT TO stockroom_connector
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::uuid);
