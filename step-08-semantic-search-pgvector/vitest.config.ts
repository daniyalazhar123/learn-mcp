import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "vitest/config";

// Reads a variable from process.env or from this step's git-ignored .dev.vars file.
function readEnvOrDevVars(stepDir: string, keys: string[]): string {
  for (const key of keys) {
    const fromEnv = process.env[key]?.trim();
    if (fromEnv) return fromEnv;
  }

  const devVarsPath = path.join(stepDir, ".dev.vars");
  if (!fs.existsSync(devVarsPath)) return "";

  const lines = fs.readFileSync(devVarsPath, "utf8").split(/\r?\n/);
  const map = new Map<string, string>();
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
    if (value) map.set(key, value);
  }

  for (const key of keys) {
    const val = map.get(key);
    if (val) return val;
  }
  return "";
}

// Runs the tests inside the Cloudflare Workers runtime (workerd) with remoteBindings: false
// and USE_TEST_EMBEDDER="1" so unit tests and CI need no network and no Cloudflare login.
// By default TEST_HAS_REAL_POSTGRES is off (offline RLS + pgvector test driver); set
// TEST_USE_REAL_POSTGRES=1 in the environment to run against live Neon branches.
export default defineConfig(async () => {
  const stepDir = import.meta.dirname;
  const migrationsPath = path.join(stepDir, "migrations");
  const migrations = await readD1Migrations(migrationsPath);

  const sharedConnectorUrl = readEnvOrDevVars(stepDir, [
    "TEST_HYPERDRIVE_SHARED_URL",
    "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_SHARED",
  ]);
  const enterpriseConnectorUrl = readEnvOrDevVars(stepDir, [
    "TEST_HYPERDRIVE_ENTERPRISE_URL",
    "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE",
  ]);
  const sharedOwnerUrl = readEnvOrDevVars(stepDir, [
    "TEST_SHARED_OWNER_DATABASE_URL",
    "SHARED_OWNER_DATABASE_URL",
  ]);
  const enterpriseOwnerUrl = readEnvOrDevVars(stepDir, [
    "TEST_ENTERPRISE_OWNER_DATABASE_URL",
    "ENTERPRISE_OWNER_DATABASE_URL",
  ]);

  const wantRealPostgres = process.env.TEST_USE_REAL_POSTGRES?.trim() === "1";
  const hasRealPostgres = Boolean(
    wantRealPostgres && sharedConnectorUrl && enterpriseConnectorUrl,
  );

  const effectiveSharedUrl =
    sharedConnectorUrl ||
    "postgresql://stockroom_connector:localtest@127.0.0.1:5432/stockroom_shared";
  const effectiveEnterpriseUrl =
    enterpriseConnectorUrl ||
    "postgresql://stockroom_connector:localtest@127.0.0.1:5432/stockroom_enterprise";

  // @cloudflare/vitest-plugin reads CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>
  // from process.env while parsing wrangler.jsonc so no credentials ever go into wrangler.jsonc.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_SHARED = effectiveSharedUrl;
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE =
    effectiveEnterpriseUrl;

  const migration0006Path = path.join(stepDir, "db", "migrations", "0006_policy_pgvector.sql");
  const migration0006Sql = fs.existsSync(migration0006Path)
    ? fs.readFileSync(migration0006Path, "utf8")
    : "";

  const migration0008Path = path.join(
    stepDir,
    "db",
    "migrations",
    "0008_fix_policy_pgvector_schema.sql",
  );
  const migration0008Sql = fs.existsSync(migration0008Path)
    ? fs.readFileSync(migration0008Path, "utf8")
    : "";

  const retrievalEvalPath = path.join(stepDir, "evals", "retrieval.json");
  const retrievalEvalJson = fs.existsSync(retrievalEvalPath)
    ? fs.readFileSync(retrievalEvalPath, "utf8")
    : "";

  return {
    plugins: [
      cloudflareTest({
        remoteBindings: false,
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          hyperdrives: {
            HYPERDRIVE_SHARED: effectiveSharedUrl,
            HYPERDRIVE_ENTERPRISE: effectiveEnterpriseUrl,
          },
          bindings: {
            TEST_MIGRATIONS: migrations,
            BETTER_AUTH_SECRET: "test-secret-must-be-at-least-32-characters-long-for-better-auth",
            BETTER_AUTH_URL: "https://example.com",
            USE_TEST_EMBEDDER: "1",
            TEST_HAS_REAL_POSTGRES: hasRealPostgres ? "1" : "",
            TEST_SHARED_OWNER_DATABASE_URL: wantRealPostgres ? sharedOwnerUrl : "",
            TEST_ENTERPRISE_OWNER_DATABASE_URL: wantRealPostgres ? enterpriseOwnerUrl : "",
            TEST_MIGRATION_0006_SQL: migration0006Sql,
            TEST_MIGRATION_0008_SQL: migration0008Sql,
            TEST_RETRIEVAL_EVAL_JSON: retrievalEvalJson,
          },
        },
      }),
    ],
    test: {
      include: ["test/**/*.test.ts"],
      maxWorkers: 1,
      isolate: false,
      testTimeout: 30_000,
      hookTimeout: 30_000,
    },
  };
});
