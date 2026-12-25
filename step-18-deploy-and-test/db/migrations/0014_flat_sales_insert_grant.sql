-- Migration 0014: Connector INSERT grant for staging.flat_sales (Step 15).
-- seed_demo_data copies the public demo dataset from org_demo_stockroom into
-- the signed-in company using the least-privilege stockroom_connector role.
-- Migration 0005 granted only SELECT on the staging tables (the server's other
-- code only reads them), so inserting the demo flat_sales rows failed with
-- "permission denied for table flat_sales".
--
-- RLS is unchanged: staging.flat_sales stays ENABLE + FORCE ROW LEVEL SECURITY
-- with the tenant_isolation policy, so rows can only be inserted for the
-- transaction's app.tenant_id. No TRUNCATE privilege is granted.

GRANT INSERT ON TABLE staging.flat_sales TO stockroom_connector;
