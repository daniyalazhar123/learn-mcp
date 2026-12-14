-- Migration 0006: Forced Row-Level Security (RLS), tenant-scoped keys, indexes, and
-- lesson 19.10 hardening on every business and staging table.
--
-- Why ENABLE + FORCE ROW LEVEL SECURITY:
--   - ENABLE turns on policies for non-owner roles like `stockroom_app`.
--   - FORCE makes the same policies apply to the table owner too, so no role used by
--     application code, migrations, or seed scripts can accidentally skip isolation.
--
-- Why the policy applies to all roles (no `TO stockroom_app` clause):
--   - Because FORCE applies to the owner, a policy restricted only to `stockroom_app`
--     would leave the owner seeing zero rows even after setting `app.tenant_id`.
--   - With `USING (org_id = current_setting('app.tenant_id', true))` and the same
--     `WITH CHECK`, any query with no company set evaluates `org_id = NULL` (false)
--     and fails closed: zero rows read, writes rejected.

-- 1) Ensure even staging.flat_sales puts org_id in its PRIMARY KEY (book lesson 19.10:
--    every key includes the company so one tenant cannot collide with or probe another).
ALTER TABLE staging.flat_sales DROP CONSTRAINT IF EXISTS flat_sales_pkey;
ALTER TABLE staging.flat_sales ADD PRIMARY KEY (org_id, row_id);

-- 2) Cursor-pagination index for list_orders: deterministic ordering by
--    (order_date DESC, order_id DESC) within a company.
CREATE INDEX IF NOT EXISTS orders_org_date_id_desc_idx
  ON public.orders (org_id, order_date DESC, order_id DESC);

-- 3) Enable and FORCE Row-Level Security on every business table and staging table.
ALTER TABLE public.customers   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customers   FORCE ROW LEVEL SECURITY;

ALTER TABLE public.categories  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.categories  FORCE ROW LEVEL SECURITY;

ALTER TABLE public.products    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products    FORCE ROW LEVEL SECURITY;

ALTER TABLE public.orders      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders      FORCE ROW LEVEL SECURITY;

ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items FORCE ROW LEVEL SECURITY;

ALTER TABLE staging.flat_sales      ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales      FORCE ROW LEVEL SECURITY;

ALTER TABLE staging.sales_1nf       ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.sales_1nf       FORCE ROW LEVEL SECURITY;

ALTER TABLE staging.orders_2nf      ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.orders_2nf      FORCE ROW LEVEL SECURITY;

ALTER TABLE staging.order_lines_2nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.order_lines_2nf FORCE ROW LEVEL SECURITY;

-- 4) Create fail-closed tenant isolation policies for all roles on every table.
--    Both USING (SELECT/UPDATE/DELETE visibility) and WITH CHECK (INSERT/UPDATE target)
--    require org_id to match the transaction-local app.tenant_id setting.
DO $$
DECLARE
  tbl TEXT;
  tables TEXT[] := ARRAY[
    'public.customers',
    'public.categories',
    'public.products',
    'public.orders',
    'public.order_items',
    'staging.flat_sales',
    'staging.sales_1nf',
    'staging.orders_2nf',
    'staging.order_lines_2nf'
  ];
BEGIN
  FOREACH tbl IN ARRAY tables LOOP
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL '
      'USING (org_id = current_setting(''app.tenant_id'', true)) '
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      tbl
    );
  END LOOP;
END
$$;

-- 5) Close lesson 19.10 TRUNCATE gap: PostgreSQL Row-Level Security does NOT apply to
--    TRUNCATE. Revoke TRUNCATE from PUBLIC, stockroom_app, AND the table owner role,
--    and attach a SECURITY INVOKER BEFORE TRUNCATE trigger as defense-in-depth.
CREATE OR REPLACE FUNCTION public.forbid_truncate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
BEGIN
  RAISE EXCEPTION 'TRUNCATE is prohibited on tenant-isolated table %.%', TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION public.forbid_truncate() FROM PUBLIC, stockroom_app;

DO $$
DECLARE
  tbl TEXT;
  tables TEXT[] := ARRAY[
    'public.customers',
    'public.categories',
    'public.products',
    'public.orders',
    'public.order_items',
    'staging.flat_sales',
    'staging.sales_1nf',
    'staging.orders_2nf',
    'staging.order_lines_2nf'
  ];
BEGIN
  FOREACH tbl IN ARRAY tables LOOP
    EXECUTE format('REVOKE TRUNCATE ON TABLE %s FROM PUBLIC, stockroom_app, CURRENT_USER', tbl);
    EXECUTE format('DROP TRIGGER IF EXISTS block_truncate ON %s', tbl);
    EXECUTE format(
      'CREATE TRIGGER block_truncate BEFORE TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION public.forbid_truncate()',
      tbl
    );
  END LOOP;
END
$$;
