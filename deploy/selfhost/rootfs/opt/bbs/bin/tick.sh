#!/usr/bin/env bash
# Trigger the worker's idempotent loopback tick endpoint.
# Usage: tick.sh [regular|daily|boot]
set -euo pipefail

. /opt/bbs/bin/env.sh

mode="${1:-regular}"
url="http://127.0.0.1:${BBS_WORKER_PORT}/internal/tick"
if [ "$mode" = "daily" ]; then
  url="${url}?daily=1"
fi

# Retry briefly in case the worker is just coming up or busy.
max_attempts=6
sleep_secs=5
if [ "$mode" = "boot" ]; then
  max_attempts=24
  sleep_secs=5
fi

for attempt in $(seq 1 "$max_attempts"); do
  if curl -fsS -X POST "$url" >/dev/null 2>&1; then
    echo "{\"service\":\"scheduler\",\"level\":\"info\",\"msg\":\"tick trigger ok\",\"mode\":\"${mode}\",\"attempt\":${attempt}}"
    exit 0
  fi
  sleep "$sleep_secs"
done

echo "{\"service\":\"scheduler\",\"level\":\"warn\",\"msg\":\"tick trigger did not succeed after retries\",\"mode\":\"${mode}\"}" >&2
exit 1
