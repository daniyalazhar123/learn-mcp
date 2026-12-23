-- Migration 0009: Background bulk order imports (Step 12, Cloudflare Queues).
-- Two tables per tenant database:
--   public.imports        one row per bulk_import_orders call (the job header)
--   public.import_rows    one row per CSV data row (per-row status + reason)
-- Idempotency: UNIQUE (import_id, row_number) means a redelivered queue message
-- can never create a duplicate order row. RLS enabled + FORCED with the standard
-- tenant_isolation policy keeps every import private to its company.

CREATE TABLE IF NOT EXISTS public.imports (
  import_id  TEXT        NOT NULL,
  org_id     TEXT        NOT NULL,
  user_id    TEXT        NOT NULL,
  status     TEXT        NOT NULL DEFAULT 'processing',
  total_rows INTEGER     NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE IF NOT EXISTS public.import_rows (
  org_id         TEXT        NOT NULL,
  import_id      TEXT        NOT NULL,
  user_id        TEXT        NOT NULL,
  row_number     INTEGER     NOT NULL,
  status         TEXT        NOT NULL DEFAULT 'pending',
  failure_reason TEXT,
  order_id       TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  CONSTRAINT import_rows_status_check CHECK (
    status IN ('pending', 'done', 'failed', 'refused')
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS import_rows_unique_row
  ON public.import_rows (import_id, row_number);

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['public.imports', 'public.import_rows']
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL ' ||
      'USING (org_id = current_setting(''app.tenant_id'', true)) ' ||
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      tbl
    );
  END LOOP;
END
$$;

-- Least privilege for the connector role: DML only, never TRUNCATE or DDL.
-- Idempotent, so it is safe to re-run against a database that already has it.
REVOKE TRUNCATE ON TABLE public.imports, public.import_rows FROM PUBLIC, stockroom_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.imports, public.import_rows TO stockroom_connector;
