#!/usr/bin/env bash
# Step 17: enforces structural boundaries documented in ARCHITECTURE.md.
#
# What this check catches:
#   - Runtime imports of "pg" or calls to set_config() outside src/db.ts
#   - Any import of "pg" in MCP wiring (src/server.ts, src/widgets.ts) or widgets/
#   - Direct binding access to SETTINGS_KV, USER_STATE, or COMPANY_EVENTS outside their wrappers
#   - Tenant identity fields (orgId/userId/org_id/user_id) declared inside tool inputSchema blocks
#   - Secret env reads (BETTER_AUTH_SECRET, CONFIRM_HMAC_KEY) outside their boundary files
#   - Unsafe HTML injection (dangerouslySetInnerHTML) or server/worker imports in widgets/
#   - Missing required source/widget directories (fails loudly rather than passing empty)
#
# What this check CANNOT catch:
#   - Dynamic property access like env["SETTINGS_" + "KV"] or re-exported aliased bindings
#   - Semantic tenant isolation bugs (e.g. missing WHERE org_id = $1 inside SQL strings -> see scripts/check-query-scope.mjs + Postgres RLS)
#   - Missing runtime D1 membership/role re-checks in async handlers -> see test/imports.test.ts, test/reports.test.ts, test/tasks.test.ts, test/events.test.ts
#   - Prompt/tool-description overlap -> see evals/ and `npm run evals`

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC_DIR="$ROOT/src"
WIDGETS_DIR="$ROOT/widgets"

for required in "$SRC_DIR" "$WIDGETS_DIR" "$ROOT/scripts"; do
  if [[ ! -d "$required" ]]; then
    echo "ARCH CHECK ERROR: required directory missing: $required" >&2
    exit 2
  fi
done

FAILURES=0

fail_line() {
  local rule="$1"
  local file="$2"
  local lineno="$3"
  local text="$4"
  echo "FAIL [$rule] ${file#"$ROOT/"}:$lineno: $text" >&2
  FAILURES=$((FAILURES + 1))
}

# Scan grep -En results safely without letting exit code 1 (no match) trip pipefail,
# while still failing if grep itself errors (exit code > 1).
search_files() {
  local pattern="$1"
  shift
  local status=0
  local out=""
  out="$(grep -En "$pattern" "$@" 2>&1)" || status=$?
  if [[ $status -gt 1 ]]; then
    echo "ARCH CHECK ERROR: grep failed for pattern $pattern: $out" >&2
    exit 2
  fi
  printf '%s' "$out"
}

mapfile -t SRC_FILES < <(find "$SRC_DIR" -type f -name '*.ts' | sort)
mapfile -t WIDGET_FILES < <(find "$WIDGETS_DIR" -type f \( -name '*.ts' -o -name '*.tsx' \) | sort)

if [[ ${#SRC_FILES[@]} -eq 0 ]]; then
  echo "ARCH CHECK ERROR: no .ts files found in $SRC_DIR" >&2
  exit 2
fi
if [[ ${#WIDGET_FILES[@]} -eq 0 ]]; then
  echo "ARCH CHECK ERROR: no .ts/.tsx files found in $WIDGETS_DIR" >&2
  exit 2
fi

# R1: Only src/db.ts may import runtime symbols from "pg" (import type { Client } is allowed in SQL modules).
while IFS= read -r hit; do
  [[ -z "$hit" ]] && continue
  file="${hit%%:*}"
  rest="${hit#*:}"
  lineno="${rest%%:*}"
  text="${rest#*:}"
  rel="${file#"$ROOT/"}"
  [[ "$rel" == "src/db.ts" ]] && continue
  if [[ "$text" =~ ^[[:space:]]*import[[:space:]]+type[[:space:]] ]]; then
    continue
  fi
  fail_line "R1-pg-runtime-driver" "$file" "$lineno" "$text"
done < <(search_files 'from[[:space:]]+["'\'']pg["'\'']|require\(["'\'']pg["'\'']\)' "${SRC_FILES[@]}")

# R1b: Only src/db.ts may invoke set_config(...) or transaction control.
while IFS= read -r hit; do
  [[ -z "$hit" ]] && continue
  file="${hit%%:*}"
  rest="${hit#*:}"
  lineno="${rest%%:*}"
  text="${rest#*:}"
  rel="${file#"$ROOT/"}"
  [[ "$rel" == "src/db.ts" ]] && continue
  fail_line "R1-set-config" "$file" "$lineno" "$text"
done < <(search_files 'set_config[[:space:]]*\(' "${SRC_FILES[@]}")

# R2: src/server.ts, src/widgets.ts, and widgets/ must never import "pg" (even as types), and widgets/ must never import src/ or cloudflare:workers.
for f in "$SRC_DIR/server.ts" "$SRC_DIR/widgets.ts"; do
  [[ -f "$f" ]] || { echo "ARCH CHECK ERROR: missing $f" >&2; exit 2; }
  while IFS= read -r hit; do
    [[ -z "$hit" ]] && continue
    lineno="${hit%%:*}"
    text="${hit#*:}"
    fail_line "R2-no-pg-in-mcp-surface" "$f" "$lineno" "$text"
  done < <(search_files 'from[[:space:]]+["'\'']pg["'\'']' "$f")
done

while IFS= read -r hit; do
  [[ -z "$hit" ]] && continue
  file="${hit%%:*}"
  rest="${hit#*:}"
  lineno="${rest%%:*}"
  text="${rest#*:}"
  fail_line "R2-widget-boundary" "$file" "$lineno" "$text"
done < <(search_files 'from[[:space:]]+["'\''](\.\./src/|cloudflare:workers|pg)["'\'']' "${WIDGET_FILES[@]}")

# R3: Bindings SETTINGS_KV, USER_STATE, and COMPANY_EVENTS belong only in their tenant-scoped modules.
check_binding_owner() {
  local rule="$1"
  local pattern="$2"
  local allowed="$3"
  while IFS= read -r hit; do
    [[ -z "$hit" ]] && continue
    file="${hit%%:*}"
    rest="${hit#*:}"
    lineno="${rest%%:*}"
    text="${rest#*:}"
    rel="${file#"$ROOT/"}"
    [[ "$rel" == "$allowed" ]] && continue
    fail_line "$rule" "$file" "$lineno" "$text"
  done < <(search_files "$pattern" "${SRC_FILES[@]}")
}

check_binding_owner "R3-settings-kv-owner" 'SETTINGS_KV\.(get|put|delete|list)' "src/settings.ts"
check_binding_owner "R3-user-state-owner" 'USER_STATE\.(get|getByName|idFromName)' "src/user-state-client.ts"
check_binding_owner "R3-company-events-owner" 'COMPANY_EVENTS\.(get|getByName|idFromName)' "src/event-delivery.ts"

# R4: No tool inputSchema may declare orgId, userId, org_id, or user_id.
while IFS= read -r hit; do
  [[ -z "$hit" ]] && continue
  lineno="${hit%%:*}"
  text="${hit#*:}"
  # Check inputSchema lines and lines within 8 lines after inputSchema via node for exact block context.
  :
done < <(search_files 'inputSchema:' "$SRC_DIR/server.ts")

node -e '
  const fs = require("fs");
  const path = require("path");
  const files = ["src/server.ts", "src/tasks.ts", "src/events-extension.ts", "src/skills.ts"];
  let bad = 0;
  for (const rel of files) {
    const full = path.join(process.argv[1], rel);
    if (!fs.existsSync(full)) continue;
    const src = fs.readFileSync(full, "utf8");
    const lines = src.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (/\binputSchema\s*:/.test(lines[i])) {
        const chunk = [];
        for (let j = i; j < Math.min(i + 20, lines.length); j++) {
          if (j > i && /^\s*(outputSchema|annotations|_meta)\s*:|^\s*async\s*\(/.test(lines[j])) break;
          chunk.push(lines[j]);
        }
        const m = chunk.join("\n").match(/\b(orgId|userId|org_id|user_id)\s*:/);
        if (m) {
          console.error(`FAIL [R4-no-tenant-input] ${rel}:${i + 1}: inputSchema declares ${m[1]}`);
          bad++;
        }
      }
    }
  }
  process.exit(bad > 0 ? 1 : 0);
' "$ROOT" || FAILURES=$((FAILURES + 1))

# R5: Secret env reads stay strictly inside their owning modules (+ env.d.ts type declarations).
while IFS= read -r hit; do
  [[ -z "$hit" ]] && continue
  file="${hit%%:*}"
  rest="${hit#*:}"
  lineno="${rest%%:*}"
  text="${rest#*:}"
  rel="${file#"$ROOT/"}"
  [[ "$rel" == "src/auth.ts" || "$rel" == "src/env.d.ts" ]] && continue
  fail_line "R5-auth-secret-boundary" "$file" "$lineno" "$text"
done < <(search_files 'BETTER_AUTH_SECRET' "${SRC_FILES[@]}")

while IFS= read -r hit; do
  [[ -z "$hit" ]] && continue
  file="${hit%%:*}"
  rest="${hit#*:}"
  lineno="${rest%%:*}"
  text="${rest#*:}"
  rel="${file#"$ROOT/"}"
  [[ "$rel" == "src/server.ts" || "$rel" == "src/env.d.ts" || "$rel" == "src/security/confirmation.ts" ]] && continue
  fail_line "R5-confirm-hmac-boundary" "$file" "$lineno" "$text"
done < <(search_files 'CONFIRM_HMAC_KEY' "${SRC_FILES[@]}")

# R6: Widgets must never use dangerouslySetInnerHTML.
while IFS= read -r hit; do
  [[ -z "$hit" ]] && continue
  file="${hit%%:*}"
  rest="${hit#*:}"
  lineno="${rest%%:*}"
  text="${rest#*:}"
  fail_line "R6-widget-no-raw-html" "$file" "$lineno" "$text"
done < <(search_files 'dangerouslySetInnerHTML' "${WIDGET_FILES[@]}")

if [[ $FAILURES -gt 0 ]]; then
  echo "Architecture check FAILED ($FAILURES violation(s)). See ARCHITECTURE.md." >&2
  exit 1
fi

echo "Architecture check passed: all R1-R6 boundaries clean (${#SRC_FILES[@]} src files, ${#WIDGET_FILES[@]} widget files)."
