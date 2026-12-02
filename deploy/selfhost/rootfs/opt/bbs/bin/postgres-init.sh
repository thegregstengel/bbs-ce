#!/usr/bin/env bash
# First-boot initialization for embedded Postgres 17 (skipped when DATABASE_URL
# is set). Runs Postgres under the `bbs` user (mapped to PUID:PGID) so /data
# carries one uniform owner across NAS datasets and Docker volumes.
set -euo pipefail

if [ -n "${DATABASE_URL:-}" ]; then
  exit 0
fi

PGBIN=/usr/lib/postgresql/17/bin
PGDATA=/data/postgres
SECRET_PW=/data/secrets/game-db-password

if [ -f "${PGDATA}/PG_VERSION" ]; then
  have_major="$(tr -d '[:space:]' < "${PGDATA}/PG_VERSION")"
  if [ "$have_major" != "17" ]; then
    echo "{\"service\":\"postgres-init\",\"level\":\"error\",\"msg\":\"Data directory ${PGDATA} is PostgreSQL ${have_major}, but this image runs PostgreSQL 17. Restore from a pg_dump backup into a fresh /data/postgres directory.\"}" >&2
    exit 1
  fi
  if [ ! -s "$SECRET_PW" ]; then
    echo "{\"service\":\"postgres-init\",\"level\":\"error\",\"msg\":\"${PGDATA} exists but ${SECRET_PW} is missing.\"}" >&2
    exit 1
  fi
  exit 0
fi

echo "{\"service\":\"postgres-init\",\"level\":\"info\",\"msg\":\"initializing embedded PostgreSQL 17 cluster\"}"
s6-setuidgid bbs "${PGBIN}/initdb" \
  -D "$PGDATA" \
  -U bbs \
  -E UTF8 \
  --locale=C.UTF-8 \
  --auth-local=peer \
  --auth-host=scram-sha-256 >/dev/null

pw="$(head -c 32 /dev/urandom | base64 | tr -dc A-Za-z0-9 | head -c 32)"
umask 077
printf '%s' "$pw" > "$SECRET_PW"
chown bbs:bbs "$SECRET_PW"
chmod 600 "$SECRET_PW"

s6-setuidgid bbs "${PGBIN}/pg_ctl" -D "$PGDATA" -o "-c listen_addresses='' -k /run/postgresql" -w start >/dev/null
s6-setuidgid bbs psql -h /run/postgresql -U bbs -v ON_ERROR_STOP=1 -v pw="$pw" --dbname postgres >/dev/null <<'SQL'
CREATE ROLE game LOGIN PASSWORD :'pw';
CREATE DATABASE bbs OWNER game;
SQL
s6-setuidgid bbs "${PGBIN}/pg_ctl" -D "$PGDATA" -m fast -w stop >/dev/null
echo "{\"service\":\"postgres-init\",\"level\":\"info\",\"msg\":\"embedded PostgreSQL 17 initialized\"}"
