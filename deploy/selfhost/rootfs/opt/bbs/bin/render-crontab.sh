#!/usr/bin/env bash
# Render the supercronic crontab into ${BBS_RUN_DIR}/crontab.
set -euo pipefail

. /opt/bbs/bin/env.sh

OUT="${BBS_RUN_DIR}/crontab"
mkdir -p "${BBS_RUN_DIR}"

{
  echo "# World tick dead-man triggers (UTC)"
  echo "5 */4 * * * /opt/bbs/bin/tick.sh regular"
  echo "15 0 * * * /opt/bbs/bin/tick.sh daily"
  if [ "${BBS_BACKUPS}" != "off" ]; then
    echo "# Verified database backups"
    echo "17 * * * * /opt/bbs/bin/backup.sh hourly"
    echo "30 2 * * * /opt/bbs/bin/backup.sh daily"
  fi
} > "$OUT"
