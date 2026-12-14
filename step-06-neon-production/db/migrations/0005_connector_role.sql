-- Migration 0005: Create the least-privilege connector role (`stockroom_app`) with NOBYPASSRLS.
--
-- Why this role is created in SQL rather than the Neon console/API:
-- Roles created in the Neon console or API are added to `neon_superuser`, which grants
-- BYPASSRLS and silently skips every Row-Level Security policy. Creating the role in SQL
-- with explicit NOBYPASSRLS guarantees Postgres enforces RLS on every Worker query.
--
-- Password handling:
-- No password is hardcoded in committed SQL. `scripts/migrate.mjs` sets the role password
-- from CONNECTOR_ROLE_PASSWORD (or the password in CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE)
-- from the git-ignored .dev.vars file or environment.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app
      LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION
      NOBYPASSRLS;
  ELSE
    ALTER ROLE stockroom_app
      LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION
      NOBYPASSRLS;
  END IF;
END
$$;

-- Prevent the connector role from creating objects or changing schemas.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM stockroom_app;
REVOKE CREATE ON SCHEMA staging FROM PUBLIC;
REVOKE CREATE ON SCHEMA staging FROM stockroom_app;

-- Grant only schema traversal (USAGE) on public and staging.
GRANT USAGE ON SCHEMA public TO stockroom_app;
GRANT USAGE ON SCHEMA staging TO stockroom_app;

-- Keep migration bookkeeping table private to the owner role.
REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC, stockroom_app;

-- Least-privilege DML on the 3NF business tables: read and write business rows,
-- never TRUNCATE, TRIGGER, REFERENCES, or DDL.
REVOKE ALL ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items
FROM PUBLIC, stockroom_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items
TO stockroom_app;

-- Read-only access to staging tables so compare_designs and describe_schema work
-- while keeping staging data immutable from the Worker.
REVOKE ALL ON TABLE
  staging.flat_sales,
  staging.sales_1nf,
  staging.orders_2nf,
  staging.order_lines_2nf
FROM PUBLIC, stockroom_app;

GRANT SELECT ON TABLE
  staging.flat_sales,
  staging.sales_1nf,
  staging.orders_2nf,
  staging.order_lines_2nf
TO stockroom_app;

-- Ensure future functions and tables created by the owner do not accidentally grant
-- EXECUTE or TRUNCATE to PUBLIC or stockroom_app.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, stockroom_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA staging
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, stockroom_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE TRUNCATE ON TABLES FROM PUBLIC, stockroom_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA staging
  REVOKE TRUNCATE ON TABLES FROM PUBLIC, stockroom_app;
