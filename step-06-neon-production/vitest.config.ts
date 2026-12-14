import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "vitest/config";

function parseDevVars(stepDir: string): Record<string, string> {
  const devVarsPath = path.join(stepDir, ".dev.vars");
  const out: Record<string, string> = {};
  if (!fs.existsSync(devVarsPath)) return out;

  const lines = fs.readFileSync(devVarsPath, "utf8").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (value) out[key] = value;
  }
  return out;
}

// Resolves the local Hyperdrive connector connection string (stockroom_app, NOBYPASSRLS)
// and the owner connection string (used ONLY by test setup/teardown and role audits).
function resolveTestDbUrls(stepDir: string) {
  const devVars = parseDevVars(stepDir);
  const hyperdriveUrl =
    process.env.TEST_HYPERDRIVE_URL?.trim() ||
    process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE?.trim() ||
    devVars.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE?.trim() ||
    "";
  const ownerUrl =
    process.env.TEST_OWNER_DATABASE_URL?.trim() ||
    process.env.OWNER_DATABASE_URL?.trim() ||
    devVars.OWNER_DATABASE_URL?.trim() ||
    "";
  return { hyperdriveUrl, ownerUrl };
}

// Runs the tests inside the Workers runtime, so they behave like the deployed Worker
// including the Miniflare HYPERDRIVE binding and D1 AUTH_DB.
export default defineConfig(async () => {
  const stepDir = import.meta.dirname;
  const migrationsPath = path.join(stepDir, "migrations");
  const migrations = await readD1Migrations(migrationsPath);
  const { hyperdriveUrl, ownerUrl } = resolveTestDbUrls(stepDir);
  const effectiveHyperdriveUrl =
    hyperdriveUrl || "postgresql://stockroom_app:unconfigured@127.0.0.1:5432/neondb";
  // @cloudflare/vitest-plugin checks this env var when parsing wrangler.jsonc's
  // hyperdrive binding before merging miniflare overrides.
  if (!process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE) {
    process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = effectiveHyperdriveUrl;
  }
  const serverSource = fs.readFileSync(path.join(stepDir, "src", "server.ts"), "utf8");
  const wranglerConfig = fs.readFileSync(path.join(stepDir, "wrangler.jsonc"), "utf8");

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // Bind HYPERDRIVE to the least-privilege connector role connection string.
          hyperdrives: {
            HYPERDRIVE: effectiveHyperdriveUrl,
          },
          bindings: {
            TEST_MIGRATIONS: migrations,
            BETTER_AUTH_SECRET: "test-secret-must-be-at-least-32-characters-long-for-better-auth",
            BETTER_AUTH_URL: "https://example.com",
            // Test-only bindings so tests can audit roles/RLS, static boundaries, and seed isolated orgs.
            TEST_HYPERDRIVE_CONFIGURED: hyperdriveUrl ? "true" : "false",
            TEST_OWNER_DATABASE_URL: ownerUrl,
            TEST_SERVER_SOURCE: serverSource,
            TEST_WRANGLER_CONFIG: wranglerConfig,
          },
        },
      }),
    ],
    test: {
      include: ["test/**/*.test.ts"],
      testTimeout: 30_000,
      hookTimeout: 30_000,
    },
  };
});
