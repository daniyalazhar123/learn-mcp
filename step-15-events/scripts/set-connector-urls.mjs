// Build connector (least-privilege) connection strings for the two tenant branches
// from the owner URLs in .dev.vars and the connector role password, then store them
// in git-ignored .dev.vars. Never prints secrets - only masked confirmation output.
import fs from "node:fs";

const vars = {};
for (const line of fs.readFileSync(".dev.vars", "utf8").split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.+)\s*$/);
  if (m) vars[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
}

const CONNECTOR = "stockroom_connector";
const pw = vars["CONNECTOR_ROLE_PASSWORD"] || "";
if (!pw || pw.startsWith("replace-with")) {
  console.error("CONNECTOR_ROLE_PASSWORD not set in .dev.vars - aborting");
  process.exit(1);
}
const encodedPw = encodeURIComponent(pw);

function connectorUrl(ownerUrl) {
  try {
    const u = new URL(ownerUrl);
    u.username = CONNECTOR;
    u.password = encodedPw;
    // Neon pooler endpoints keep the full hostname; no direct endpoints for Hyperdrive.
    return u.toString();
  } catch {
    return null;
  }
}

const shared = connectorUrl(vars["SHARED_OWNER_DATABASE_URL"]);
const enterprise = connectorUrl(vars["ENTERPRISE_OWNER_DATABASE_URL"]);
if (!shared || !enterprise) {
  console.error("Owner URLs missing or malformed in .dev.vars - aborting");
  process.exit(1);
}

// Rewrite .dev.vars, replacing the placeholder connector strings with real ones.
const lines = fs.readFileSync(".dev.vars", "utf8").split(/\r?\n/);
const replacements = {
  CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_SHARED: shared,
  CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE: enterprise,
};
const out = lines.map((line) => {
  const m = line.match(/^\s*([A-Z_]+)\s*=/);
  if (m && replacements[m[1]]) return `${m[1]}=${replacements[m[1]]}`;
  return line;
});
fs.writeFileSync(".dev.vars", out.join("\n"), "utf8");
console.log(
  "Updated .dev.vars connector strings for SHARED and ENTERPRISE (values not shown)",
);
