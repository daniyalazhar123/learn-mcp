-- Migration 0011: Durable year-end sales reports (Step 13, Cloudflare Workflows).
-- One row per report/run, scoped to the company that started it. The Workflow
-- updates status/current_step as each durable step advances, so get_report_status
-- can show progress without keeping any job state in the Worker's memory.
--
-- Idempotency: PRIMARY KEY (org_id, report_id) plus upserts means a retried
-- Workflow step can never create a duplicate report row.
-- RLS is enabled and FORCED with the standard tenant_isolation policy.

CREATE TABLE IF NOT EXISTS public.sales_reports (
  org_id            TEXT        NOT NULL CHECK (length(trim(org_id)) > 0),
  report_id         TEXT        NOT NULL CHECK (length(trim(report_id)) > 0),
  user_id           TEXT        NOT NULL CHECK (length(trim(user_id)) > 0),
  year              INTEGER     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  status            TEXT        NOT NULL DEFAULT 'queued' CHECK (
    status IN ('queued', 'running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')
  ),
  current_step      TEXT        NOT NULL DEFAULT 'queued',
  summary           JSONB,
  approver_user_id  TEXT,
  failure_reason    TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, report_id)
);

CREATE INDEX IF NOT EXISTS sales_reports_org_created_idx
  ON public.sales_reports (org_id, created_at DESC);

ALTER TABLE public.sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_reports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.sales_reports;
CREATE POLICY tenant_isolation ON public.sales_reports FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON TABLE public.sales_reports FROM PUBLIC, stockroom_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sales_reports TO stockroom_connector;
