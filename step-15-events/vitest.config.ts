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

// Derives stockroom_connector's table privileges from the committed migration
// files so the seed test can run as the least-privilege connector role rather
// than bypassing grants. A missing GRANT in a migration then fails the test.
function loadConnectorGrants(stepDir: string): Record<string, string[]> {
  const grantsDir = path.join(stepDir, "db", "migrations");
  if (!fs.existsSync(grantsDir)) return {};
  const map = new Map<string, Set<string>>();
  const files = fs
    .readdirSync(grantsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const raw = fs
      .readFileSync(path.join(grantsDir, file), "utf8")
      .replace(/--.*$/gm, "");
    for (const rawStatement of raw.split(";")) {
      const statement = rawStatement.replace(/\s+/g, " ").trim();
      if (!statement) continue;
      const grant = statement.match(
        /^GRANT\s+(.+?)\s+ON\s+(?:TABLE\s+)?(.+?)\s+TO\s+(.+)$/i,
      );
      if (grant) {
        const roles = grant[3].split(",").map((role) => role.trim().toLowerCase());
        if (!roles.includes("stockroom_connector")) continue;
        const privileges = grant[1]
          .split(",")
          .map((priv) => priv.trim().toUpperCase())
          .filter(Boolean);
        for (const object of grant[2].split(",").map((item) => item.trim())) {
          if (!object.includes(".")) continue;
          const key = object.toLowerCase();
          const set = map.get(key) ?? new Set<string>();
          for (const priv of privileges) set.add(priv);
          map.set(key, set);
        }
      }
      const revoke = statement.match(
        /^REVOKE\s+(.+?)\s+ON\s+(?:TABLE\s+)?(.+?)\s+FROM\s+(.+)$/i,
      );
      if (revoke) {
        const roles = revoke[3].split(",").map((role) => role.trim().toLowerCase());
        if (!roles.includes("stockroom_connector") && !roles.includes("public")) continue;
        const privileges = revoke[1]
          .split(",")
          .map((priv) => priv.trim().toUpperCase())
          .filter(Boolean);
        for (const object of revoke[2].split(",").map((item) => item.trim())) {
          if (!object.includes(".")) continue;
          const key = object.toLowerCase();
          const set = map.get(key);
          if (!set) continue;
          for (const priv of privileges) {
            if (priv === "ALL") set.clear();
            else set.delete(priv);
          }
        }
      }
    }
  }
  return Object.fromEntries(
    [...map.entries()].map(([table, privs]) => [table, [...privs].sort()]),
  );
}

// Runs the tests inside the Cloudflare Workers runtime (workerd) so Auth, D1,
// Workers KV, Hyperdrive bindings, and MCP routing behave like production.
export default defineConfig(async () => {
  const stepDir = import.meta.dirname;
  const migrationsPath = path.join(stepDir, "migrations");
  const migrations = await readD1Migrations(migrationsPath);
  const connectorGrants = loadConnectorGrants(stepDir);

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

  // Run deterministic offline Workers-runtime tests by default so `npm test`
  // never flakes on live Neon network latency. Set RUN_LIVE_NEON_TESTS=1 to
  // execute the live Neon Postgres integration suite explicitly.
  const runLiveNeon = process.env.RUN_LIVE_NEON_TESTS === "1";
  const hasRealPostgres = runLiveNeon && Boolean(sharedConnectorUrl && enterpriseConnectorUrl);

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

  return {
    plugins: [
      cloudflareTest({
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
            TEST_HAS_REAL_POSTGRES: hasRealPostgres ? "1" : "",
            TEST_SHARED_OWNER_DATABASE_URL: sharedOwnerUrl,
            TEST_ENTERPRISE_OWNER_DATABASE_URL: enterpriseOwnerUrl,
            TEST_CONNECTOR_GRANTS: JSON.stringify(connectorGrants),
          },
        },
      }),
    ],
    test: {
      include: ["test/**/*.test.ts"],
      testTimeout: runLiveNeon ? 45_000 : 30_000,
      hookTimeout: 90_000,
    },
  };
});
