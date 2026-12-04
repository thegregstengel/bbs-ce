#!/usr/bin/env bash
# Validate container settings, align the `bbs` UID/GID to PUID/PGID when
# running as root, and prepare writable directories.
set -euo pipefail

die() {
  echo "{\"service\":\"bbs-init\",\"level\":\"error\",\"msg\":$(printf '%s' "$*" | node -e 'const fs=require("fs");console.log(JSON.stringify(fs.readFileSync(0,"utf8")))')}" >&2
  exit 1
}

if [ "${AUTH_MODE:-local}" != "local" ]; then
  die "This self-hosted image supports AUTH_MODE=local only (got AUTH_MODE=${AUTH_MODE})."
fi

if [ -n "${AUTH_SIGNING_KEY:-}" ] && [ -n "${AUTH_SIGNING_KEY_FILE:-}" ]; then
  die "Set either AUTH_SIGNING_KEY or AUTH_SIGNING_KEY_FILE, not both."
fi

# Validate port numbers.
for var in BBS_HTTP_PORT BBS_HTTPS_PORT; do
  val="${!var:-}"
  if [ -n "$val" ] && ! [[ "$val" =~ ^[0-9]+$ && "$val" -ge 1 && "$val" -le 65535 ]]; then
    die "${var} must be an integer between 1 and 65535 (got ${val})."
  fi
done

# Validate TLS mode.
case "${BBS_TLS:-auto}" in
  auto|internal|off) ;;
  *) die "BBS_TLS must be auto, internal, or off (got ${BBS_TLS})." ;;
esac

# Validate Caddyfile interpolation inputs so malformed values cannot inject
# unexpected Caddy directives.
if [ -n "${BBS_DOMAIN:-}" ] && ! [[ "${BBS_DOMAIN}" =~ ^[A-Za-z0-9._-]+$ ]]; then
  die "BBS_DOMAIN must be a valid hostname without scheme or whitespace (got ${BBS_DOMAIN})."
fi
if [ -n "${BBS_ACME_EMAIL:-}" ] && ! [[ "${BBS_ACME_EMAIL}" =~ ^[^[:space:]\"{}]+@[^[:space:]\"{}]+$ ]]; then
  die "BBS_ACME_EMAIL must be a valid email address (got ${BBS_ACME_EMAIL})."
fi
if [ -n "${BBS_TRUSTED_PROXIES:-}" ]; then
  for cidr in $(printf '%s' "${BBS_TRUSTED_PROXIES}" | tr ',' ' '); do
    if ! [[ "$cidr" =~ ^[0-9a-fA-F.:/]+$ ]]; then
      die "BBS_TRUSTED_PROXIES entries must be IP addresses or CIDRs (got ${cidr})."
    fi
  done
fi

if [ "$(id -u)" -eq 0 ]; then
  target_uid="${PUID:-1000}"
  target_gid="${PGID:-1000}"
  [[ "$target_uid" =~ ^[0-9]+$ ]] || die "PUID must be a numeric UID (got ${target_uid})."
  [[ "$target_gid" =~ ^[0-9]+$ ]] || die "PGID must be a numeric GID (got ${target_gid})."

  cur_gid="$(id -g bbs)"
  cur_uid="$(id -u bbs)"
  if [ "$target_gid" -ne "$cur_gid" ]; then
    groupmod -o -g "$target_gid" bbs
  fi
  if [ "$target_uid" -ne "$cur_uid" ]; then
    usermod -o -u "$target_uid" -g "$target_gid" bbs
  fi

  mkdir -p /run/bbs /run/postgresql /run/bbs/stats /run/bbs/caddy
  chown -R bbs:bbs /run/bbs /run/postgresql

  ensure_data_owner() {
    local d
    for d in "$@"; do
      if [ -e "$d" ] && [ "$(stat -c '%u:%g' "$d")" != "${target_uid}:${target_gid}" ]; then
        chown -R bbs:bbs /data
        return
      fi
    done
  }

  # Prepare /data directories if /data is writable (embedded DB always requires it).
  if [ -z "${DATABASE_URL:-}" ]; then
    mkdir -p /data/postgres /data/secrets /data/backups/hourly /data/backups/daily /data/backups/pre-upgrade /data/caddy /data/stats
    chmod 700 /data/postgres /data/secrets
    ensure_data_owner /data /data/postgres /data/secrets /data/backups /data/caddy /data/stats
  else
    # External DB: if /data is writable, prepare subdirs; if stateless/read-only,
    # ensure a signing key was explicitly supplied.
    if [ -w /data ] 2>/dev/null; then
      mkdir -p /data/secrets /data/caddy /data/stats
      chmod 700 /data/secrets
      if [ "${BBS_BACKUPS:-on}" != "off" ]; then
        mkdir -p /data/backups/hourly /data/backups/daily /data/backups/pre-upgrade
      fi
      ensure_data_owner /data /data/secrets /data/caddy /data/stats
    else
      if [ -z "${AUTH_SIGNING_KEY:-}" ] && { [ -z "${AUTH_SIGNING_KEY_FILE:-}" ] || [ ! -r "${AUTH_SIGNING_KEY_FILE}" ]; }; then
        die "External database with read-only or absent /data requires AUTH_SIGNING_KEY or a readable AUTH_SIGNING_KEY_FILE."
      fi
    fi
  fi
else
  # Non-root direct execution (--user): external DB only, no chown.
  if [ -z "${DATABASE_URL:-}" ]; then
    die "Running directly as non-root (--user) requires an external DATABASE_URL. For embedded Postgres, start as root with PUID and PGID."
  fi
  if [ -w /data ] 2>/dev/null; then
    mkdir -p /data/secrets /data/caddy /data/stats
    chmod 700 /data/secrets
    if [ "${BBS_BACKUPS:-on}" != "off" ]; then
      mkdir -p /data/backups/hourly /data/backups/daily /data/backups/pre-upgrade
    fi
  fi
  if [ -z "${AUTH_SIGNING_KEY:-}" ]; then
    key_file="${AUTH_SIGNING_KEY_FILE:-/data/secrets/auth-signing-key.pem}"
    key_dir="$(dirname "$key_file")"
    if [ ! -e "$key_dir" ]; then
      mkdir -p "$key_dir" 2>/dev/null || true
    fi
    if [ ! -r "$key_file" ] && [ ! -w "$key_dir" ]; then
      die "Running without root requires AUTH_SIGNING_KEY or a readable/writable AUTH_SIGNING_KEY_FILE (checked ${key_file})."
    fi
  fi
  mkdir -p "${BBS_RUN_DIR:-/tmp/bbs-run}/stats" "${BBS_RUN_DIR:-/tmp/bbs-run}/caddy"
fi
