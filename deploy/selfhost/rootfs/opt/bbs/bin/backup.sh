#!/usr/bin/env bash
# Verified PostgreSQL custom-format backup with retention pruning.
# Usage: backup.sh [hourly|daily|pre-upgrade|manual]
set -euo pipefail

. /opt/bbs/bin/env.sh

tier="${1:-manual}"
case "$tier" in
  hourly)      keep="${BBS_BACKUP_KEEP_HOURLY:-48}" ;;
  daily)       keep="${BBS_BACKUP_KEEP_DAILY:-14}" ;;
  pre-upgrade) keep=3 ;;
  manual)      keep=0 ;;
  *) echo "backup.sh: unknown tier '${tier}' (expected hourly, daily, pre-upgrade, manual)" >&2; exit 2 ;;
esac

PGBIN=/usr/lib/postgresql/17/bin
DEST_DIR="${BBS_BACKUP_DIR}/${tier}"
mkdir -p "$DEST_DIR"

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
tmp="${DEST_DIR}/.bbs-${stamp}.dump.tmp"
final="${DEST_DIR}/bbs-${stamp}.dump"

trap 'rm -f "$tmp"' EXIT

"${PGBIN}/pg_dump" --format=custom --no-owner --no-privileges --file="$tmp" "$DATABASE_URL"
"${PGBIN}/pg_restore" --list "$tmp" >/dev/null
mv "$tmp" "$final"
chmod 600 "$final"
trap - EXIT

# Prune older dumps for rolling tiers.
if [ "$keep" -gt 0 ]; then
  # shellcheck disable=SC2012
  ls -1t "${DEST_DIR}"/bbs-*.dump 2>/dev/null | tail -n +"$((keep + 1))" | xargs -r rm -f
fi

size_bytes="$(stat -c %s "$final")"
echo "{\"service\":\"backup\",\"level\":\"info\",\"msg\":\"backup ok\",\"tier\":\"${tier}\",\"file\":\"${final}\",\"bytes\":${size_bytes}}"
