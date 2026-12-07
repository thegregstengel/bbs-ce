#!/usr/bin/env bash
# Restore a verified pg_dump custom-format archive into the BBS database.
# Requires `--confirm <bbs-name>` (name-typed confirmation).
# Usage: restore.sh <dump-file> --confirm <bbs-name>
set -euo pipefail

. /opt/bbs/bin/env.sh

if [ "$#" -lt 3 ] || [ "$2" != "--confirm" ]; then
  echo "usage: bbs restore <dump-file> --confirm <bbs-name>" >&2
  exit 2
fi

dump_file="$1"
confirm_name="$3"

if [ ! -r "$dump_file" ]; then
  echo "bbs restore: file not readable: ${dump_file}" >&2
  exit 1
fi

PGBIN=/usr/lib/postgresql/18/bin

# Verify the archive before touching the live database.
if ! "${PGBIN}/pg_restore" --list "$dump_file" >/dev/null 2>&1; then
  echo "bbs restore: archive failed pg_restore --list verification: ${dump_file}" >&2
  exit 1
fi

# Read the current BBS name (falls back to "bbs" if the BBS has not been named yet).
current_name="$("${PGBIN}/psql" "$DATABASE_URL" -Atc "SELECT coalesce(nullif(trim(value->>'name'), ''), 'bbs') FROM game_config WHERE scope = 'global' AND key = 'site' LIMIT 1" 2>/dev/null || true)"
current_name="${current_name:-bbs}"

if [ "$confirm_name" != "$current_name" ]; then
  echo "bbs restore: confirmation mismatch. Pass --confirm \"${current_name}\" to proceed." >&2
  exit 1
fi

echo "{\"service\":\"restore\",\"level\":\"info\",\"msg\":\"starting database restore\",\"file\":\"${dump_file}\"}"

# Stop game and worker during restore when supervised by s6.
s6_stopped=0
if [ -d /run/service/game ] && command -v s6-svc >/dev/null 2>&1; then
  s6-svc -wd -d /run/service/game /run/service/worker 2>/dev/null || true
  s6_stopped=1
fi

cleanup() {
  if [ "$s6_stopped" -eq 1 ]; then
    s6-svc -u /run/service/game /run/service/worker 2>/dev/null || true
  fi
}
trap cleanup EXIT

# Drop and recreate public + drizzle + pgboss schemas so pg_restore starts clean
# without requiring superuser privileges on external databases.
"${PGBIN}/psql" "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS drizzle CASCADE; DROP SCHEMA IF EXISTS pgboss CASCADE; CREATE SCHEMA public;" >/dev/null
"${PGBIN}/pg_restore" --no-owner --no-privileges --exit-on-error --dbname="$DATABASE_URL" "$dump_file"

# Run migrations idempotently in case the backup came from an earlier version.
cd /app/game
node node_modules/@bbs/db/dist/migrate.js

echo "{\"service\":\"restore\",\"level\":\"info\",\"msg\":\"restore complete\",\"file\":\"${dump_file}\"}"
