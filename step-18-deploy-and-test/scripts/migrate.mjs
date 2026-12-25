// Multi-database numbered SQL migration runner for Step 07 (shared + dedicated Neon databases).
// Applies the exact same numbered files from db/migrations/ to every configured tenant database
// so shared-tier and enterprise-tier databases always share an identical schema and RLS policies.
//
// Reads owner connection strings from environment variables or git-ignored .dev.vars:
//   - SHARED_OWNER_DATABASE_URL      (required when migrating shared DB)
//   - ENTERPRISE_OWNER_DATABASE_URL  (optional; migrated alongside shared DB when set)
//   - TENANT_DATABASE_URLS           (optional JSON object: {"shared":"...","enterprise":"..."})
//   - DATABASE_URL                   (fallback single-database URL)
//   - CONNECTOR_ROLE_PASSWORD        (optional password applied to stockroom_connector role)
//
// Usage:
//   npm run db:migrate

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stepDir = path.resolve(__dirname, "..");
const migrationsDir = path.join(stepDir, "db", "migrations");

export function loadDevVars(baseDir = stepDir) {
  const vars = {};
  const devVarsPath = path.join(baseDir, ".dev.vars");
  if (fs.existsSync(devVarsPath)) {
    const lines = fs.readFileSync(devVarsPath, "utf8").split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eqIdx = line.indexOf("=");
      if (eqIdx <= 0) continue;
      const key = line.slice(0, eqIdx).trim();
      let value = line.slice(eqIdx + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (value) vars[key] = value;
    }
  }
  return vars;
}

export function getConfigValue(key, baseDir = stepDir) {
  if (process.env[key]?.trim()) return process.env[key].trim();
  const devVars = loadDevVars(baseDir);
  return devVars[key]?.trim() || "";
}

export function loadTenantDatabaseTargets(baseDir = stepDir) {
  const rawJson = getConfigValue("TENANT_DATABASE_URLS", baseDir);
  if (rawJson) {
    const parsed = JSON.parse(rawJson);
    const entries = Object.entries(parsed)
      .filter(([, url]) => typeof url === "string" && url.trim().length > 0)
      .map(([name, url]) => ({ name, connectionString: url.trim() }));
    if (entries.length > 0) return entries;
  }

  const targets = [];
  const sharedUrl = getConfigValue("SHARED_OWNER_DATABASE_URL", baseDir);
  const enterpriseUrl = getConfigValue("ENTERPRISE_OWNER_DATABASE_URL", baseDir);

  if (sharedUrl) targets.push({ name: "shared", connectionString: sharedUrl });
  if (enterpriseUrl) targets.push({ name: "enterprise", connectionString: enterpriseUrl });

  if (targets.length === 0) {
    const fallbackUrl = getConfigValue("DATABASE_URL", baseDir);
    if (fallbackUrl) {
      targets.push({ name: "default", connectionString: fallbackUrl });
    }
  }

  if (targets.length === 0) {
    throw new Error(
      "No owner database URLs found. Set SHARED_OWNER_DATABASE_URL (and ENTERPRISE_OWNER_DATABASE_URL) " +
        "in .dev.vars or the environment. See .dev.vars.example.",
    );
  }
  return targets;
}

export async function runMigrations(connectionString, options = {}) {
  const client = new Client({ connectionString });
  // Always attach an error listener so a dropped socket logs cleanly instead of
  // crashing Node with an unhandled 'error' event.
  client.on("error", (err) => {
    console.error("Postgres migration client error:", err.message);
  });

  await client.connect();
  const appliedNow = [];
  const skipped = [];

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        version    TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const { rows } = await client.query(
      `SELECT version FROM public.schema_migrations ORDER BY version ASC`,
    );
    const alreadyApplied = new Set(rows.map((r) => r.version));

    const files = fs
      .readdirSync(migrationsDir)
      .filter((name) => name.endsWith(".sql"))
      .sort((a, b) => a.localeCompare(b));

    for (const file of files) {
      if (alreadyApplied.has(file)) {
        skipped.push(file);
        continue;
      }

      const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(`INSERT INTO public.schema_migrations (version) VALUES ($1)`, [file]);
        await client.query("COMMIT");
        appliedNow.push(file);
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw new Error(
          `Migration ${file} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    // Configure connector role login password safely via pg format('%L') when supplied.
    if (options.connectorPassword) {
      await client.query("BEGIN");
      try {
        await client.query(`SELECT set_config('app.connector_pw', $1, true)`, [
          options.connectorPassword,
        ]);
        await client.query(`
          DO $$
          BEGIN
            EXECUTE format(
              'ALTER ROLE stockroom_connector WITH LOGIN PASSWORD %L',
              current_setting('app.connector_pw', true)
            );
          END
          $$;
        `);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      }
    }

    return { appliedNow, skipped };
  } finally {
    await client.end().catch(() => {});
  }
}

export async function runMigrationsAcrossAllTenants(baseDir = stepDir) {
  const targets = loadTenantDatabaseTargets(baseDir);
  const connectorPassword = getConfigValue("CONNECTOR_ROLE_PASSWORD", baseDir);
  const results = [];

  for (const target of targets) {
    const outcome = await runMigrations(target.connectionString, {
      connectorPassword: connectorPassword || undefined,
    });
    results.push({ name: target.name, ...outcome });
  }
  return results;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const results = await runMigrationsAcrossAllTenants();
  for (const result of results) {
    console.log(
      `[${result.name}] applied: ${result.appliedNow.length ? result.appliedNow.join(", ") : "none"} | skipped: ${result.skipped.length}`,
    );
  }
}
