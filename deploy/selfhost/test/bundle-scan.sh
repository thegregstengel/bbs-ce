#!/usr/bin/env bash
# Bundle scan for the self-hosted image (plan §11).
# Fails if any official project identifier, credential, or hosted API hostname
# leaks into the built web client or admin console bundles.
#
# Usage: bundle-scan.sh <web-dir> <console-dir>
set -euo pipefail

web_dir="${1:?usage: bundle-scan.sh <web-dir> <console-dir>}"
console_dir="${2:?usage: bundle-scan.sh <web-dir> <console-dir>}"

fail=0

check_absent() {
  local dir="$1"
  local label="$2"
  local pattern="$3"
  local hits
  hits="$(grep -rnE --exclude='*.map' "$pattern" "$dir" || true)"
  if [ -n "$hits" ]; then
    echo "FAIL [$label] found forbidden pattern ($pattern) in $dir:" >&2
    echo "$hits" | head -n 10 >&2
    fail=1
  fi
}

# Patterns forbidden in BOTH web and console bundles.
for pair in \
  "prod-project|bigbangsmugglers-prod" \
  "stag-project|bigbangsmugglers-stag" \
  "firebase-api-key|AIza[0-9A-Za-z_-]{20,}" \
  "cloud-run-url|\\.run\\.app" \
  "prod-api|api\\.bigbangsmugglers\\.com" \
  "official-recaptcha|6Le[0-9A-Za-z_-]{35,}"
do
  label="${pair%%|*}"
  pattern="${pair#*|}"
  check_absent "$web_dir" "web:$label" "$pattern"
  check_absent "$console_dir" "console:$label" "$pattern"
done

# Console must not contain the staging API hostname either.
check_absent "$console_dir" "console:stag-api" "api-staging\\.bigbangsmugglers\\.com"

# Web bundle: api-staging.bigbangsmugglers.com currently appears once as the
# unreachable STAGING_API_FALLBACK constant in apiBase.ts (removed in CE1).
# Fail if it appears more than once so no new reference slips in.
stag_hits="$({ grep -roE --exclude='*.map' 'api-staging\.bigbangsmugglers\.com' "$web_dir" || true; } | wc -l)"
if [ "$stag_hits" -gt 1 ]; then
  echo "FAIL [web:stag-api] expected at most 1 fallback occurrence, found $stag_hits" >&2
  fail=1
fi

# Verify runtime config script tag is present in both HTML entries.
for html in "$web_dir/index.html" "$console_dir/index.html"; do
  if ! grep -q '<script src="/bbs-config.js"></script>' "$html"; then
    echo "FAIL missing /bbs-config.js script tag in $html" >&2
    fail=1
  fi
done

if [ "$fail" -ne 0 ]; then
  exit 1
fi
echo "bundle-scan: PASS (web=$web_dir, console=$console_dir, stag-fallback=$stag_hits)"
