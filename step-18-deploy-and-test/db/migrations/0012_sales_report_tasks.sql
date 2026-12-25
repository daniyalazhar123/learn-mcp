-- Migration 0012: Durable MCP Tasks for sales reports (Step 14).
-- Each task row maps 1:1 to a Cloudflare Workflow instance (task_id = report_id),
-- so any stateless Worker copy can answer tasks/get, tasks/update and tasks/cancel.
-- RLS is enabled and FORCED with the standard tenant_isolation policy.
--
-- Task mode reports complete without the Step 13 manager approval wait, and a
-- cancelled task records a clear report status too.

ALTER TABLE public.sales_reports
  DROP CONSTRAINT IF EXISTS sales_reports_status_check;

ALTER TABLE public.sales_reports
  ADD CONSTRAINT sales_reports_status_check CHECK (
    status IN (
      'queued',
      'running',
      'awaiting_approval',
      'awaiting_confirmation',
      'published',
      'completed',
      'cancelled',
      'refused',
      'expired',
      'failed'
    )
  );

CREATE TABLE IF NOT EXISTS public.sales_report_tasks (
  org_id              TEXT        NOT NULL CHECK (length(trim(org_id)) > 0),
  task_id             TEXT        NOT NULL CHECK (length(trim(task_id)) > 0),
  report_id           TEXT        NOT NULL CHECK (length(trim(report_id)) > 0),
  user_id             TEXT        NOT NULL CHECK (length(trim(user_id)) > 0),
  principal           TEXT        NOT NULL CHECK (length(trim(principal)) > 0),
  status              TEXT        NOT NULL DEFAULT 'working' CHECK (
    status IN ('working', 'input_required', 'completed', 'failed', 'cancelled')
  ),
  status_message      TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  ttl_ms              BIGINT,
  poll_interval_ms    INTEGER,
  expires_at          TIMESTAMPTZ,
  pending_requests    JSONB       NOT NULL DEFAULT '{}'::jsonb,
  pending_responses   JSONB       NOT NULL DEFAULT '{}'::jsonb,
  used_input_keys     JSONB       NOT NULL DEFAULT '[]'::jsonb,
  context             JSONB       NOT NULL DEFAULT '{}'::jsonb,
  client_capabilities JSONB,
  result              JSONB,
  error               JSONB,
  PRIMARY KEY (org_id, task_id)
);

CREATE INDEX IF NOT EXISTS sales_report_tasks_org_created_idx
  ON public.sales_report_tasks (org_id, created_at DESC);

ALTER TABLE public.sales_report_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_report_tasks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.sales_report_tasks;
CREATE POLICY tenant_isolation ON public.sales_report_tasks FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON TABLE public.sales_report_tasks FROM PUBLIC, stockroom_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sales_report_tasks TO stockroom_connector;
