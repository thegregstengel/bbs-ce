#!/usr/bin/env bash
# Container entrypoint:
# - Started as root (Docker, EC2, TrueNAS SCALE): delegates to s6-overlay v3
#   (/init), which maps PUID/PGID, supervises embedded Postgres (when
#   DATABASE_URL is unset), runs migrations, and manages game, worker, Caddy,
#   and supercronic.
# - Started directly as non-root (--user, e.g. ECS Fargate with external DB):
#   validates settings, runs migrations, and supervises game, worker, Caddy,
#   and supercronic cleanly with reverse-order graceful shutdown.
set -euo pipefail

if [ "$(id -u)" -eq 0 ]; then
  exec /init "$@"
fi

# Non-root direct execution path (external DATABASE_URL required).
export BBS_RUN_DIR="${BBS_RUN_DIR:-/tmp/bbs-run}"
mkdir -p "$BBS_RUN_DIR"

/opt/bbs/bin/bbs-init.sh
. /opt/bbs/bin/env.sh

/opt/bbs/bin/migrate.sh
/opt/bbs/bin/render-caddyfile.sh
/opt/bbs/bin/render-crontab.sh

PIDS=()
CADDY_PID=""
SCHED_PID=""
GAME_PID=""
WORKER_PID=""

shutdown() {
  # Reverse stop order: Caddy & scheduler first -> lame duck -> game & worker.
  [ -n "$CADDY_PID" ] && kill -TERM "$CADDY_PID" 2>/dev/null || true
  [ -n "$SCHED_PID" ] && kill -TERM "$SCHED_PID" 2>/dev/null || true
  [ -n "$CADDY_PID" ] && wait "$CADDY_PID" 2>/dev/null || true
  [ -n "$SCHED_PID" ] && wait "$SCHED_PID" 2>/dev/null || true
  [ -n "$GAME_PID" ] && kill -TERM "$GAME_PID" 2>/dev/null || true
  [ -n "$WORKER_PID" ] && kill -TERM "$WORKER_PID" 2>/dev/null || true
  [ -n "$GAME_PID" ] && wait "$GAME_PID" 2>/dev/null || true
  [ -n "$WORKER_PID" ] && wait "$WORKER_PID" 2>/dev/null || true
  exit 0
}
trap shutdown TERM INT

if [ ! -f "${BBS_RUN_DIR}/upgrade-failed" ]; then
  (
    cd /app/game
    export PORT="${BBS_GAME_PORT}" SHUTDOWN_LAME_DUCK_MS=3000
    exec node dist/index.js
  ) &
  GAME_PID=$!
  PIDS+=("$GAME_PID")

  (
    cd /app/worker
    export PORT="${BBS_WORKER_PORT}" SHUTDOWN_GRACE_MS=75000
    exec node dist/index.js
  ) &
  WORKER_PID=$!
  PIDS+=("$WORKER_PID")

  (
    /opt/bbs/bin/tick.sh boot || true
    exec supercronic "${BBS_RUN_DIR}/crontab"
  ) &
  SCHED_PID=$!
  PIDS+=("$SCHED_PID")
fi

(
  export XDG_DATA_HOME="${BBS_CADDY_DIR}" XDG_CONFIG_HOME="${BBS_CADDY_DIR}"
  exec caddy run --config "${BBS_RUN_DIR}/Caddyfile" --adapter caddyfile
) &
CADDY_PID=$!
PIDS+=("$CADDY_PID")

# Wait for any critical process to exit, then shut down cleanly.
wait -n "${PIDS[@]}"
status=$?
shutdown
exit "$status"
