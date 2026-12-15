-- Step 07: Tenant routing registry (shared vs. dedicated enterprise Neon database).
-- Lives in AUTH_DB (D1) beside "organization" and "member" so every /mcp request
-- resolves { orgId, userId, role, tier, databaseBinding } in a single D1 lookup
-- before any Neon Postgres connection is opened.

CREATE TABLE IF NOT EXISTS "tenants" (
  "org_id" text NOT NULL PRIMARY KEY REFERENCES "organization" ("id") ON DELETE CASCADE,
  "tier" text NOT NULL DEFAULT 'shared' CHECK ("tier" IN ('shared', 'enterprise')),
  "database_binding" text NOT NULL DEFAULT 'HYPERDRIVE_SHARED',
  "created_at" text NOT NULL
);

CREATE INDEX IF NOT EXISTS "tenants_tier_idx" ON "tenants" ("tier");
