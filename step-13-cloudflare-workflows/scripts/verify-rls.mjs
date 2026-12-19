// Read-only verification of the connector role and RLS on the tenant databases.
// Uses the owner connection strings from .dev.vars; prints no secrets, only verdicts.
import fs from "node:fs";
import { Client } from "pg";

const vars = {};
for (const line of fs.readFileSync(".dev.vars", "utf8").split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.+)\s*$/);
  if (m) vars[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
}

const results = [];
for (const [name, key] of [
  ["shared", "SHARED_OWNER_DATABASE_URL"],
  ["enterprise", "ENTERPRISE_OWNER_DATABASE_URL"],
]) {
  const client = new Client({ connectionString: vars[key] });
  client.on("error", () => {});
  await client.connect();
  try {
    const role = await client.query(
      `SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname = 'stockroom_connector'`,
    );
    const rls = await client.query(
      `SELECT c.relname, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
         FROM pg_class c
        WHERE c.relkind = 'r'
          AND c.relnamespace = 'public'::regnamespace
          AND c.relrowsecurity = true
          AND c.relforcerowsecurity = true
        ORDER BY c.relname`,
    );
    const all = await client.query(
      `SELECT count(*)::int AS n FROM pg_class
        WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace`,
    );
    const connector = role.rows[0];
    const bypass = connector ? connector.rolbypassrls : null;
    const verdict =
      connector && bypass === false && rls.rows.length > 0 ? "PASS" : "FAIL";
    console.log(
      `[${name}] stockroom_connector rolbypassrls=${bypass} | business tables RLS enabled+forced: ${rls.rows.length}/${all.rows[0].n} (${rls.rows.map((r) => r.relname).join(", ")}) | ${verdict}`,
    );
    results.push({ name, verdict });
  } finally {
    await client.end().catch(() => {});
  }
}
const failed = results.filter((r) => r.verdict === "FAIL");
process.exitCode = failed.length > 0 ? 1 : 0;
