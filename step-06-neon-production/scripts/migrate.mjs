// Numbered SQL migration runner for Neon Postgres (runs as the owner role).
// Reads SQL files from db/migrations/ in filename order, records applied files in
// public.schema_migrations, and runs each migration inside its own transaction.
//
// Usage:
//   npm run db:migrate
//   OWNER_DATABASE_URL="postgresql://..." npm run db:migrate

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stepDir = path.resolve(__dirname, "..");
const migrationsDir = path.join(stepDir, "db", "migrations");
const DEMO_ORG_ID = "org_demo_stockroom";

export function parseDevVars(baseDir = stepDir) {
  const devVarsPath = path.join(baseDir, ".dev.vars");
  const vars = {};
  if (!fs.existsSync(devVarsPath)) return vars;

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
    vars[key] = value;
  }
  return vars;
}

export function loadOwnerDatabaseUrl(baseDir = stepDir) {
  if (process.env.OWNER_DATABASE_URL?.trim()) {
    return process.env.OWNER_DATABASE_URL.trim();
  }
  if (process.env.DATABASE_URL?.trim()) {
    return process.env.DATABASE_URL.trim();
  }
  const devVars = parseDevVars(baseDir);
  if (devVars.OWNER_DATABASE_URL?.trim()) {
    return devVars.OWNER_DATABASE_URL.trim();
  }
  if (devVars.DATABASE_URL?.trim()) {
    return devVars.DATABASE_URL.trim();
  }
  throw new Error(
    "OWNER_DATABASE_URL is not set in the environment or .dev.vars. " +
      "Copy .dev.vars.example to .dev.vars and add your Neon owner connection string.",
  );
}

export function loadConnectorRolePassword(baseDir = stepDir) {
  if (process.env.CONNECTOR_ROLE_PASSWORD?.trim()) {
    return process.env.CONNECTOR_ROLE_PASSWORD.trim();
  }
  const devVars = parseDevVars(baseDir);
  if (devVars.CONNECTOR_ROLE_PASSWORD?.trim()) {
    return devVars.CONNECTOR_ROLE_PASSWORD.trim();
  }
  const localHyperdrive =
    process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE?.trim() ||
    devVars.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE?.trim();
  if (localHyperdrive) {
    try {
      const parsed = new URL(localHyperdrive);
      if (parsed.password) {
        return decodeURIComponent(parsed.password);
      }
    } catch {
      // Ignore malformed URL here; caller handles connection string validation.
    }
  }
  return null;
}

export async function runMigrations(
  connectionString,
  options = {},
) {
  const connectorPassword = options.connectorPassword ?? null;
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
        // Set app.tenant_id inside the migration transaction so any data migration
        // targeting the demo org works cleanly even after FORCE ROW LEVEL SECURITY.
        await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [DEMO_ORG_ID]);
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

    // Apply the connector role password from env/.dev.vars (never hardcoded in SQL).
    if (connectorPassword) {
      await client.query(
        `ALTER ROLE stockroom_app WITH PASSWORD ${client.escapeLiteral(connectorPassword)}`,
      );
    }

    return { appliedNow, skipped, passwordUpdated: Boolean(connectorPassword) };
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const connectionString = loadOwnerDatabaseUrl();
  const connectorPassword = loadConnectorRolePassword();
  const { appliedNow, skipped, passwordUpdated } = await runMigrations(connectionString, {
    connectorPassword,
  });
  if (appliedNow.length > 0) {
    console.log("Applied migrations:", appliedNow.join(", "));
  } else {
    console.log("No pending migrations.");
  }
  if (skipped.length > 0) {
    console.log("Already applied:", skipped.join(", "));
  }
  if (passwordUpdated) {
    console.log("Updated stockroom_app connector role password from environment/.dev.vars.");
  }
}
