-- Migration 0007: Per-company sales playbooks for Step 10 (Skills over MCP).
-- Stores each company's plain-data sales targets, product terms, and sign-off steps
-- under forced Row-Level Security (RLS) so each tenant reads and writes only its own row.
--
-- Applied identically to BOTH the shared Neon database and every dedicated
-- enterprise Neon database. Purely additive so Step 09 continues running unchanged.

CREATE TABLE IF NOT EXISTS public.company_playbooks (
  org_id         TEXT NOT NULL PRIMARY KEY CHECK (length(trim(org_id)) > 0),
  sales_targets  TEXT NOT NULL CHECK (length(trim(sales_targets)) BETWEEN 1 AND 500),
  product_terms  TEXT NOT NULL CHECK (length(trim(product_terms)) BETWEEN 1 AND 500),
  sign_off_steps TEXT NOT NULL CHECK (length(trim(sign_off_steps)) BETWEEN 1 AND 500),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Seed default demo playbook before forcing RLS.
INSERT INTO public.company_playbooks (org_id, sales_targets, product_terms, sign_off_steps)
VALUES (
  'org_demo_stockroom',
  'Monthly revenue target: 15,000 USD; flag single orders above company salesThreshold for review.',
  'Core SKUs: packaging supplies and warehouse consumables; report revenue using historical order_items.unit_price.',
  'Orders above salesThreshold require sales-manager sign-off before shipment; cancelled orders require reason review.'
)
ON CONFLICT (org_id) DO NOTHING;

-- Enable and FORCE Row-Level Security (fail closed when app.tenant_id is unset).
ALTER TABLE public.company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbooks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.company_playbooks;
CREATE POLICY tenant_isolation ON public.company_playbooks
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Enforce least privilege on the connector role (no TRUNCATE, no DDL).
REVOKE TRUNCATE ON TABLE public.company_playbooks FROM PUBLIC, stockroom_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_playbooks TO stockroom_connector;
