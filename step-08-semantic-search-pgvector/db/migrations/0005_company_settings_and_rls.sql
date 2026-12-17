-- Migration 0005: Per-company settings, forced Row-Level Security (RLS), and
-- least-privilege connector role (`stockroom_connector`, NOBYPASSRLS).
--
-- Applied identically to BOTH the shared Neon database and every dedicated
-- enterprise Neon database so enterprise tenants also get defense-in-depth RLS.

-- 1. Per-company settings stored in Neon (cached in Workers KV under org:<orgId>:settings).
CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id                  TEXT NOT NULL PRIMARY KEY CHECK (length(trim(org_id)) > 0),
  currency                TEXT NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month INTEGER NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold         NUMERIC(12, 2) NOT NULL DEFAULT 1000.00 CHECK (sales_threshold >= 0),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Seed default settings for the demo company before forcing RLS.
INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold)
VALUES ('org_demo_stockroom', 'USD', 1, 1000.00)
ON CONFLICT (org_id) DO NOTHING;

-- 2. Enable and FORCE Row-Level Security on EVERY business and staging table.
--    Policies apply to ALL roles (including the table owner, because of FORCE) and
--    fail closed: current_setting('app.tenant_id', true) returns NULL when unset,
--    so org_id = NULL matches zero rows and rejects every write.
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'public.customers',
    'public.categories',
    'public.products',
    'public.orders',
    'public.order_items',
    'public.company_settings',
    'staging.flat_sales',
    'staging.sales_1nf',
    'staging.orders_2nf',
    'staging.order_lines_2nf'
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

-- 3. Create the least-privilege connector role in SQL (NOT via the Neon console,
--    because console-created roles join neon_superuser and inherit BYPASSRLS).
--    Password is NEVER hardcoded in SQL: scripts/migrate.mjs configures it from
--    CONNECTOR_ROLE_PASSWORD in .dev.vars / environment when present.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    CREATE ROLE stockroom_connector
      LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOBYPASSRLS;
  ELSE
    ALTER ROLE stockroom_connector
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOBYPASSRLS;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_roles
    WHERE rolname = 'stockroom_connector'
      AND rolsuper IS NOT FALSE
  ) THEN
    RAISE EXCEPTION 'stockroom_connector must have rolsuper = false';
  END IF;
END
$$;

-- 4. Enforce least privilege and close RLS gaps (book lesson 19.10):
--    - No DDL / CREATE rights on public or staging schemas.
--    - No TRUNCATE rights (Postgres RLS does not apply to TRUNCATE).
--    - Connector role may read/write public business tables and read staging tables.
REVOKE CREATE ON SCHEMA public FROM PUBLIC, stockroom_connector;
REVOKE CREATE ON SCHEMA staging FROM PUBLIC, stockroom_connector;
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM PUBLIC, stockroom_connector;
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA staging FROM PUBLIC, stockroom_connector;
REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC, stockroom_connector;

GRANT USAGE ON SCHEMA public TO stockroom_connector;
GRANT USAGE ON SCHEMA staging TO stockroom_connector;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items,
  public.company_settings
TO stockroom_connector;

GRANT SELECT ON
  staging.flat_sales,
  staging.sales_1nf,
  staging.orders_2nf,
  staging.order_lines_2nf
TO stockroom_connector;
