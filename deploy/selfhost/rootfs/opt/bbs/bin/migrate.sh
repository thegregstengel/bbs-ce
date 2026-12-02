#!/usr/bin/env bash
# Wait for Postgres, enforce forward-only upgrades with a verified pre-upgrade
# backup, and apply Drizzle migrations + idempotent seeds.
#
# If a migration fails during an upgrade, marks /run/bbs/upgrade-failed so
# Caddy serves a clear 503 error page while game and worker stay stopped.
set -euo pipefail

. /opt/bbs/bin/env.sh

PGBIN=/usr/lib/postgresql/17/bin
RUN_DIR="${BBS_RUN_DIR}"
UPGRADE_FAILED_MARKER="${RUN_DIR}/upgrade-failed"
rm -f "$UPGRADE_FAILED_MARKER"

run_as_bbs() {
  if [ "$(id -u)" -eq 0 ]; then
    s6-setuidgid bbs "$@"
  else
    "$@"
  fi
}

# Wait until Postgres accepts connections.
ready=0
for _ in $(seq 1 120); do
  if [ "$BBS_DB_MODE" = "embedded" ]; then
    if "${PGBIN}/pg_isready" -q -h 127.0.0.1 -p 5432 -U game -d bbs; then
      ready=1
      break
    fi
  else
    if "${PGBIN}/pg_isready" -q -d "$DATABASE_URL"; then
      ready=1
      break
    fi
  fi
  sleep 0.25
done
if [ "$ready" -ne 1 ]; then
  echo "{\"service\":\"migrate\",\"level\":\"error\",\"msg\":\"database did not become ready in time\"}" >&2
  exit 1
fi

# Version tracking & pre-upgrade backup (when /data is writable).
VERSION_FILE="/data/VERSION"
CUR_VER="${BBS_VERSION:-0.0.0-dev}"
if [ -w /data ] 2>/dev/null && [ -f "$VERSION_FILE" ]; then
  PREV_VER="$(tr -d '[:space:]' < "$VERSION_FILE")"
  if [ -n "$PREV_VER" ] && [ "$PREV_VER" != "$CUR_VER" ]; then
    # Refuse downgrades when both versions are numeric semver (X.Y.Z).
    if [[ "$PREV_VER" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] && [[ "$CUR_VER" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      lowest="$(printf '%s\n%s\n' "$PREV_VER" "$CUR_VER" | sort -V | head -n 1)"
      if [ "$lowest" = "$CUR_VER" ]; then
        echo "{\"service\":\"migrate\",\"level\":\"error\",\"msg\":\"refusing downgrade from ${PREV_VER} to ${CUR_VER}; migrations are forward-only\"}" >&2
        exit 1
      fi
    fi
    if [ "${BBS_BACKUPS}" != "off" ]; then
      echo "{\"service\":\"migrate\",\"level\":\"info\",\"event\":\"upgrade.backup\",\"from\":\"${PREV_VER}\",\"to\":\"${CUR_VER}\"}"
      run_as_bbs /opt/bbs/bin/backup.sh pre-upgrade
    fi
  fi
fi

echo "{\"service\":\"migrate\",\"level\":\"info\",\"msg\":\"applying migrations\",\"version\":\"${CUR_VER}\"}"
cd /app/game
if ! run_as_bbs node node_modules/@bbs/db/dist/migrate.js; then
  echo "{\"service\":\"migrate\",\"level\":\"error\",\"event\":\"upgrade.failed\",\"msg\":\"migration failed; serving maintenance error page while game and worker stay stopped\"}" >&2
  touch "$UPGRADE_FAILED_MARKER"
  exit 0
fi

if [ -w /data ] 2>/dev/null; then
  printf '%s\n' "$CUR_VER" > "$VERSION_FILE"
  if [ "$(id -u)" -eq 0 ]; then
    chown bbs:bbs "$VERSION_FILE"
  fi
fi

echo "{\"service\":\"migrate\",\"level\":\"info\",\"event\":\"upgrade.ok\",\"msg\":\"migrations applied\",\"version\":\"${CUR_VER}\"}"
