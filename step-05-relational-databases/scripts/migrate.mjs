// Simple numbered SQL migration runner for Neon Postgres.
// Reads SQL files from db/migrations/ in filename order, records applied files in
// public.schema_migrations, and runs each migration inside its own transaction.
//
// Usage:
//   npm run db:migrate
//   DATABASE_URL="postgresql://..." npm run db:migrate

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stepDir = path.resolve(__dirname, "..");
const migrationsDir = path.join(stepDir, "db", "migrations");

export function loadDatabaseUrl(baseDir = stepDir) {
  if (process.env.DATABASE_URL?.trim()) {
    return process.env.DATABASE_URL.trim();
  }
  const devVarsPath = path.join(baseDir, ".dev.vars");
  if (!fs.existsSync(devVarsPath)) {
    throw new Error(
      "DATABASE_URL is not set in the environment and .dev.vars was not found. " +
        "Copy .dev.vars.example to .dev.vars and add your Neon connection string.",
    );
  }
  const lines = fs.readFileSync(devVarsPath, "utf8").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    if (key === "DATABASE_URL") {
      let value = line.slice(eqIdx + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (value) return value;
    }
  }
  throw new Error("DATABASE_URL was not found in .dev.vars.");
}

export async function runMigrations(connectionString) {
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
        throw new Error(`Migration ${file} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    return { appliedNow, skipped };
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const connectionString = loadDatabaseUrl();
  const { appliedNow, skipped } = await runMigrations(connectionString);
  if (appliedNow.length > 0) {
    console.log("Applied migrations:", appliedNow.join(", "));
  } else {
    console.log("No pending migrations.");
  }
  if (skipped.length > 0) {
    console.log("Already applied:", skipped.join(", "));
  }
}
