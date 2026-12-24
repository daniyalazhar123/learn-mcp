-- Migration 0008: Idempotent Row-Level Security enforcement on the 6 core business tables.
-- Matches step-09-enterprise exactly: ENABLE + FORCE ROW LEVEL SECURITY and the
-- tenant_isolation policy on categories, company_settings, customers, order_items,
-- orders, and products. No DROP TABLE and no data changes.

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'public.categories',
    'public.company_settings',
    'public.customers',
    'public.order_items',
    'public.orders',
    'public.products'
  ]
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
