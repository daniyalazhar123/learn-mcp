import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "vitest/config";

// Reads DATABASE_URL from process.env (CI / explicit override) or from the
// git-ignored .dev.vars file so Worker tests connect to a real Postgres branch.
function resolveDatabaseUrl(stepDir: string): string {
  const fromEnv = process.env.TEST_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim();
  if (fromEnv) return fromEnv;

  const devVarsPath = path.join(stepDir, ".dev.vars");
  if (!fs.existsSync(devVarsPath)) return "";

  const lines = fs.readFileSync(devVarsPath, "utf8").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    if (key === "TEST_DATABASE_URL" || key === "DATABASE_URL") {
      let value = line.slice(eqIndex + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (value) return value;
    }
  }
  return "";
}

// Runs the tests inside the Workers runtime, so they behave like the deployed Worker.
export default defineConfig(async () => {
  const stepDir = import.meta.dirname;
  const migrationsPath = path.join(stepDir, "migrations");
  const migrations = await readD1Migrations(migrationsPath);
  const databaseUrl = resolveDatabaseUrl(stepDir);

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            BETTER_AUTH_SECRET: "test-secret-must-be-at-least-32-characters-long-for-better-auth",
            BETTER_AUTH_URL: "https://example.com",
            DATABASE_URL: databaseUrl,
          },
        },
      }),
    ],
    test: {
      include: ["test/**/*.test.ts"],
    },
  };
});
