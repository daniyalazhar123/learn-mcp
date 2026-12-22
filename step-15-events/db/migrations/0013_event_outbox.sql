-- Migration 0013: Transactional event outbox (Step 15, MCP Events).
-- Business changes (create_order / submit_draft) write events to this table in
-- the SAME transaction as the order, then publish them to the events Queue.
-- A failed queue send after commit leaves the row unpublished instead of losing
-- the event, and a rolled-back order never leaves an outbox row.
--
-- RLS is enabled and FORCED with the standard tenant_isolation policy so one
-- company can never read or publish another company's events.

CREATE TABLE IF NOT EXISTS public.event_outbox (
  org_id            TEXT        NOT NULL CHECK (length(trim(org_id)) > 0),
  event_id          TEXT        NOT NULL CHECK (length(trim(event_id)) > 0),
  event_name        TEXT        NOT NULL CHECK (
    event_name IN ('order.created', 'sales.threshold_reached')
  ),
  dedupe_key        TEXT        NOT NULL CHECK (length(trim(dedupe_key)) > 0),
  payload           JSONB       NOT NULL,
  occurred_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at      TIMESTAMPTZ,
  delivery_failed_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, event_id),
  CONSTRAINT event_outbox_org_dedupe_key UNIQUE (org_id, dedupe_key)
);

CREATE INDEX IF NOT EXISTS event_outbox_org_occurred_idx
  ON public.event_outbox (org_id, occurred_at DESC, event_id DESC);

ALTER TABLE public.event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_outbox FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.event_outbox;
CREATE POLICY tenant_isolation ON public.event_outbox FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON TABLE public.event_outbox FROM PUBLIC, stockroom_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.event_outbox TO stockroom_connector;
