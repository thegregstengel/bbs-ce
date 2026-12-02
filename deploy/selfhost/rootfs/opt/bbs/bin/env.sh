#!/usr/bin/env bash
# Shared environment resolution for all BBS self-hosted services and CLI calls.
# Sourced by s6 services, non-root supervisor, migrate, backup, and `bbs` CLI.

export PATH="/command:${PATH}"
export NODE_ENV=production
export SELF_HOSTED=1
export AUTH_MODE="${AUTH_MODE:-local}"
export LISTEN_HOST=127.0.0.1
export CLIENT_IP_SOURCE=proxy
export BBS_HTTP_PORT="${BBS_HTTP_PORT:-8080}"
export BBS_HTTPS_PORT="${BBS_HTTPS_PORT:-8443}"
export BBS_GAME_PORT="${BBS_GAME_PORT:-18080}"
export BBS_WORKER_PORT="${BBS_WORKER_PORT:-18081}"
export BBS_RUN_DIR="${BBS_RUN_DIR:-/run/bbs}"

# Determine whether /data is usable for durable state.
if [ -n "${DATABASE_URL:-}" ]; then
  export BBS_DB_MODE="external"
else
  export BBS_DB_MODE="embedded"
  if [ -r /data/secrets/game-db-password ]; then
    export DATABASE_URL="postgres://game:$(cat /data/secrets/game-db-password)@127.0.0.1:5432/bbs"
  fi
fi

# Signing key resolution: inline AUTH_SIGNING_KEY takes precedence when set;
# otherwise default to /data/secrets/auth-signing-key.pem.
if [ -z "${AUTH_SIGNING_KEY:-}" ] && [ -z "${AUTH_SIGNING_KEY_FILE:-}" ]; then
  export AUTH_SIGNING_KEY_FILE="/data/secrets/auth-signing-key.pem"
fi

# Scratch/output paths: fall back to BBS_RUN_DIR when /data is not writable
# (stateless external-DB deployments with no volume mounted).
if [ -z "${PUBLIC_STATS_DIR:-}" ]; then
  if [ -d /data/stats ] && [ -w /data/stats ]; then
    export PUBLIC_STATS_DIR="/data/stats"
  else
    export PUBLIC_STATS_DIR="${BBS_RUN_DIR}/stats"
  fi
fi

if [ -z "${BBS_CADDY_DIR:-}" ]; then
  if [ -d /data/caddy ] && [ -w /data/caddy ]; then
    export BBS_CADDY_DIR="/data/caddy"
  else
    export BBS_CADDY_DIR="${BBS_RUN_DIR}/caddy"
  fi
fi

if [ -z "${BBS_BACKUP_DIR:-}" ]; then
  export BBS_BACKUP_DIR="/data/backups"
fi

# Default backups off automatically when running stateless without a writable
# backup directory; embedded DB defaults backups on.
if [ -z "${BBS_BACKUPS:-}" ]; then
  if [ "$BBS_DB_MODE" = "external" ] && { [ ! -d "$BBS_BACKUP_DIR" ] || [ ! -w "$BBS_BACKUP_DIR" ]; }; then
    export BBS_BACKUPS="off"
  else
    export BBS_BACKUPS="on"
  fi
fi
