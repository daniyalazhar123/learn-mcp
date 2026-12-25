#!/usr/bin/env bash
# Architecture check for the Stockroom MCP server (Step 18).
#
# What it checks (see ARCHITECTURE.md):
#   1. Only src/server.ts imports the pg database driver.
#   2. Only the tenant gateway in src/server.ts opens transactions or sets app.tenant_id.
#   3. Only src/server.ts and src/events.ts build org:${...} tenant keys/names.
#   4. No tool input schema declares orgId, userId, org_id or user_id fields.
#   5. Only src/index.ts and src/server.ts read secret/owner environment values.
#
# What it CANNOT catch:
#   - whether a tool actually scopes its SQL to the caller's company at run time,
#   - whether a background handler re-checks membership and role before acting,
#   - whether logs leak customer data or secrets,
#   - a module that reaches the database through a helper that does not import pg,
#   - anything outside src/ (tests, scripts, generated bundles, lockfiles).
# Those are covered by the cross-tenant tests, security tests, observability tests and review.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [ ! -d src ]; then
  echo "ARCHITECTURE FAIL [setup] src directory is missing" >&2
  exit 2
fi

failures=0

fail() {
  local rule="$1" file="$2" lineno="$3" text="$4"
  echo "ARCHITECTURE FAIL [$rule] $file:$lineno: $text" >&2
  failures=$((failures + 1))
}

scan_forbidden() {
  local rule="$1" pattern="$2"
  shift 2
  local allowed="$*"
  local out status
  set +e
  out=$(grep -rnEI -- "$pattern" src 2>&1)
  status=$?
  set -e
  if [ "$status" -ne 0 ] && [ "$status" -ne 1 ]; then
    fail "$rule" "src" "0" "search failed: $out"
    return
  fi
  [ -z "$out" ] && return
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    local file="${line%%:*}"
    local rest="${line#*:}"
    local lineno="${rest%%:*}"
    local text="${rest#*:}"
    local ok=0
    for a in $allowed; do
      if [ "$file" = "$a" ]; then ok=1; fi
    done
    if [ "$ok" -eq 0 ]; then
      fail "$rule" "$file" "$lineno" "$text"
    fi
  done <<< "$out"
}

# Rule 1: database driver import boundary.
scan_forbidden "R1-pg-import-only-in-tenant-module" 'from[[:space:]]+"pg"|from[[:space:]]+'"'"'pg'"'"'|require\(["'"'"']pg["'"'"']\)' "src/server.ts"

# Rule 2: transaction and tenant-setting boundary.
scan_forbidden "R2-transactions-only-in-tenant-gateway" 'query\("BEGIN"\)|query\("COMMIT"\)|query\("ROLLBACK"\)|set_config\('"'"'app\.tenant_id'"'"'' "src/server.ts"

# Rule 3: tenant key/name construction boundary.
scan_forbidden "R3-tenant-keys-only-in-helpers" 'org:\$\{' "src/server.ts" "src/events.ts"

# Rule 5: secret/owner environment read boundary.
scan_forbidden "R5-secret-reads-only-in-index-and-server" 'BETTER_AUTH_SECRET|STATE_SECRET|SHARED_OWNER_DATABASE_URL|ENTERPRISE_OWNER_DATABASE_URL|CONNECTOR_ROLE_PASSWORD' "src/index.ts" "src/server.ts"

# Rule 4: tool input schemas must not accept a company or user ID.
set +e
mapfile -t ts_files < <(find src -type f -name '*.ts' | sort)
find_status=$?
set -e
if [ "$find_status" -ne 0 ] || [ "${#ts_files[@]}" -eq 0 ]; then
  fail "R4-schema-no-org-user-id" "src" "0" "could not list TypeScript source files"
else
  set +e
  out=$(awk '
    /inputSchema[[:space:]]*:/ { in_schema = 1; remaining = 80 }
    in_schema {
      if ($0 ~ /^[[:space:]]*(orgId|userId|org_id|user_id)[[:space:]]*:[[:space:]]*z\./) {
        print FILENAME ":" FNR ":" $0
      }
      remaining--
      if (remaining <= 0) in_schema = 0
    }
  ' "${ts_files[@]}" 2>&1)
  status=$?
  set -e
  if [ "$status" -ne 0 ]; then
    fail "R4-schema-no-org-user-id" "src" "0" "search failed: $out"
  else
    while IFS= read -r line; do
      [ -z "$line" ] && continue
      local_file="${line%%:*}"
      local_rest="${line#*:}"
      local_line="${local_rest%%:*}"
      local_text="${local_rest#*:}"
      fail "R4-schema-no-org-user-id" "$local_file" "$local_line" "$local_text"
    done <<< "$out"
  fi
fi

if [ "$failures" -gt 0 ]; then
  echo "Architecture check failed with $failures violation(s)." >&2
  exit 1
fi

echo "Architecture check passed (5 rules)."
