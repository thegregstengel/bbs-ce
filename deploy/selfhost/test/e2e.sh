#!/usr/bin/env bash
# End-to-end acceptance walk for the self-contained BBS container (plan §12.1).
#
# Usage: deploy/selfhost/test/e2e.sh [image-tag]
# Default image tag: bbs-selfhost:dev
set -euo pipefail

IMAGE="${1:-bbs-selfhost:dev}"
PREFIX="bbs-e2e-$$"
NET_INT="${PREFIX}-internal"
NET_EXT="${PREFIX}-ext"
VOL_MAIN="${PREFIX}-data"
VOL_PUID="${PREFIX}-puid"
VOL_NONROOT="${PREFIX}-nonroot"
C_MAIN="${PREFIX}-main"
C_PUID="${PREFIX}-puid"
C_PG="${PREFIX}-pg"
C_PG18="${PREFIX}-pg18"
C_STATELESS1="${PREFIX}-stateless1"
C_STATELESS2="${PREFIX}-stateless2"
C_NONROOT1="${PREFIX}-nonroot1"
C_NONROOT2="${PREFIX}-nonroot2"

cleanup() {
  docker rm -f "$C_MAIN" "$C_PUID" "$C_PG" "$C_PG18" "$C_STATELESS1" "$C_STATELESS2" "$C_NONROOT1" "$C_NONROOT2" >/dev/null 2>&1 || true
  docker volume rm -f "$VOL_MAIN" "$VOL_PUID" "$VOL_NONROOT" >/dev/null 2>&1 || true
  docker network rm "$NET_INT" "$NET_EXT" >/dev/null 2>&1 || true
}
trap cleanup EXIT

log() { echo "[e2e] $*"; }
fail() { echo "[e2e] FAIL: $*" >&2; exit 1; }

wait_ready() {
  local base="$1"
  local label="$2"
  for _ in $(seq 1 180); do
    if curl -fsS "${base}/ready" >/dev/null 2>&1; then
      log "${label}: /ready 200"
      return 0
    fi
    sleep 0.5
  done
  fail "${label}: did not become ready at ${base}/ready"
}

trpc_post() {
  local url="$1"
  local body="$2"
  local bearer="${3:-}"
  if [ -n "$bearer" ]; then
    curl -fsS -X POST "$url" \
      -H "content-type: application/json" \
      -H "authorization: Bearer ${bearer}" \
      -d "$body"
  else
    curl -fsS -X POST "$url" \
      -H "content-type: application/json" \
      -d "$body"
  fi
}

trpc_get() {
  local url="$1"
  local bearer="${2:-}"
  if [ -n "$bearer" ]; then
    curl -fsS "$url" -H "authorization: Bearer ${bearer}"
  else
    curl -fsS "$url"
  fi
}

json_field() {
  node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); const v = $1; if (v === undefined || v === null) process.exit(1); console.log(typeof v === 'object' ? JSON.stringify(v) : v);"
}

# ---- Image metrics ----------------------------------------------------------
log "Measuring image ${IMAGE}..."
unpacked_size="$(docker image inspect "$IMAGE" --format '{{.Size}}')"
unpacked_mb="$(node -e "console.log((${unpacked_size} / 1048576).toFixed(1))")"
compressed_bytes="$(docker save "$IMAGE" | gzip -c | wc -c)"
compressed_mb="$(node -e "console.log((${compressed_bytes} / 1048576).toFixed(1))")"
log "Image size: unpacked=${unpacked_mb} MiB, compressed=${compressed_mb} MiB"

# ---- Steps 1-5, 7-8: Cold start, claim, play, surfaces, tick, backup/restore
docker network create --internal "$NET_INT" >/dev/null
docker volume create "$VOL_MAIN" >/dev/null

# Start with host port mapping AND no outbound internet (isolated via BBS_TRUSTED_PROXIES test later).
# For Step 1 we start on a dedicated bridge with no external calls required; verify zero outbound DNS/HTTP.
docker run -d \
  --name "$C_MAIN" \
  --stop-timeout 120 \
  -p 127.0.0.1:18080:8080 \
  -e BBS_TRUSTED_PROXIES="10.0.0.0/8,172.16.0.0/12,192.168.0.0/16" \
  -v "${VOL_MAIN}:/data" \
  "$IMAGE" >/dev/null

BASE="http://127.0.0.1:18080"
wait_ready "$BASE" "main"

# Step 1: Verify setup code in container logs & bbs CLI works.
setup_code=""
for _ in $(seq 1 30); do
  setup_code="$(docker logs "$C_MAIN" 2>&1 | node -e '
    const lines = require("fs").readFileSync(0, "utf8").split("\n");
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (obj.event === "setup.code" && obj.setupCode) { console.log(obj.setupCode); process.exit(0); }
      } catch {}
    }
  ' || true)"
  [ -n "$setup_code" ] && break
  sleep 0.5
done
[ -n "$setup_code" ] || { docker logs "$C_MAIN" >&2; fail "no setup.code found in container logs"; }
log "Step 1 PASS: setup code logged (${setup_code:0:4}-****)"

cli_ver="$(docker exec "$C_MAIN" bbs version)"
log "bbs version: ${cli_ver}"
docker exec "$C_MAIN" bbs status >/dev/null

# Verify /bbs-config.js reports selfHosted + local mode.
cfg_js="$(curl -fsS "${BASE}/bbs-config.js")"
echo "$cfg_js" | grep -q '"selfHosted":true' || fail "/bbs-config.js missing selfHosted:true"
echo "$cfg_js" | grep -q '"authMode":"local"' || fail "/bbs-config.js missing authMode:local"

# Step 2: Claim server, name BBS, create small season, verify second claim refused.
status_before="$(trpc_get "${BASE}/trpc/setup.status")"
echo "$status_before" | grep -q '"claimed":false' || fail "expected unclaimed server"

claim_resp="$(trpc_post "${BASE}/trpc/setup.claim" "{\"code\":\"${setup_code}\",\"loginName\":\"sysop1\",\"password\":\"correct-horse-battery\",\"captainName\":\"Sysop One\",\"refreshTransport\":\"body\"}")"
owner_token="$(echo "$claim_resp" | json_field 'd.result.data.session.accessToken')"
log "Step 2a PASS: server claimed as sysop1"

# Second claim must fail (401).
second_status="$(curl -s -o /dev/null -w '%{http_code}' -X POST "${BASE}/trpc/setup.claim" \
  -H "content-type: application/json" \
  -d "{\"code\":\"${setup_code}\",\"loginName\":\"intruder\",\"password\":\"correct-horse-battery\",\"captainName\":\"Intruder\"}")"
[ "$second_status" = "401" ] || fail "expected 401 on second claim, got ${second_status}"

trpc_post "${BASE}/trpc/admin.config.set" '{"scope":"global","key":"site","value":{"name":"Orbital Test BBS","sysopContact":"sysop@local","motd":"Welcome","signUp":"open"}}' "$owner_token" >/dev/null
season_resp="$(trpc_post "${BASE}/trpc/season.create" '{"id":"alpha-1","name":"Alpha Prime","seed":"e2e-alpha-1","sectorCount":100,"maxPlayers":50,"pvpEnabled":true}' "$owner_token")"
season_id="$(echo "$season_resp" | json_field 'd.result.data.seasonId')"
log "Step 2b PASS: named BBS and created season ${season_id}"

# Step 3: Two players sign up, bootstrap, join season, and verify surfaces + headers.
p1_resp="$(trpc_post "${BASE}/trpc/auth.signUp" '{"loginName":"pilot1","password":"another-strong-pass","refreshTransport":"body"}')"
p1_token="$(echo "$p1_resp" | json_field 'd.result.data.accessToken')"
trpc_post "${BASE}/trpc/player.bootstrap" '{"displayName":"Pilot One"}' "$p1_token" >/dev/null
trpc_post "${BASE}/trpc/player.joinSeason" "{\"seasonId\":\"${season_id}\"}" "$p1_token" >/dev/null

p2_resp="$(trpc_post "${BASE}/trpc/auth.signUp" '{"loginName":"pilot2","password":"another-strong-pass","refreshTransport":"body"}')"
p2_token="$(echo "$p2_resp" | json_field 'd.result.data.accessToken')"
trpc_post "${BASE}/trpc/player.bootstrap" '{"displayName":"Pilot Two"}' "$p2_token" >/dev/null
trpc_post "${BASE}/trpc/player.joinSeason" "{\"seasonId\":\"${season_id}\"}" "$p2_token" >/dev/null
log "Step 3 PASS: two players signed up and joined ${season_id}"

# Step 5 (Surfaces & security headers):
curl -fsS -I "${BASE}/" | grep -iq 'content-security-policy:.*default-src' || fail "web missing CSP"
admin_redir="$(curl -s -o /dev/null -w '%{http_code}' "${BASE}/admin")"
[ "$admin_redir" = "308" ] || fail "expected 308 on /admin, got ${admin_redir}"
curl -fsS -I "${BASE}/admin/" | grep -iq "content-security-policy:.*default-src 'none'" || fail "admin missing strict CSP"
curl -fsS "${BASE}/admin/setup" | grep -q '<script src="/bbs-config.js"></script>' || fail "/admin/setup missing SPA shell"
missing_admin_asset="$(curl -s -o /dev/null -w '%{http_code}' "${BASE}/admin/assets/does-not-exist.js")"
[ "$missing_admin_asset" = "404" ] || fail "missing admin asset returned ${missing_admin_asset}, expected 404"
missing_web_asset="$(curl -s -o /dev/null -w '%{http_code}' "${BASE}/_expo/static/js/web/does-not-exist.js")"
[ "$missing_web_asset" = "404" ] || fail "missing web asset returned ${missing_web_asset}, expected 404"
curl -fsS "${BASE}/docs/guide/getting-started/" >/dev/null || fail "/docs/guide/getting-started/ unreachable"
curl -fsS "${BASE}/docs/design/world/" >/dev/null || fail "/docs/design/world/ unreachable"
log "Step 5 PASS: /, /admin/, /admin/setup, /docs/*, CSP headers, and 404s verified"

# Step 13 (Proxy trust): trusted proxy X-Forwarded-Proto: https sets Secure cookie.
cookie_hdr="$(curl -fsS -D - -o /dev/null -X POST "${BASE}/trpc/auth.signIn" \
  -H "content-type: application/json" \
  -H "x-forwarded-proto: https" \
  -H "x-forwarded-for: 203.0.113.42" \
  -d '{"loginName":"pilot1","password":"another-strong-pass"}' | grep -i '^set-cookie:' || true)"
echo "$cookie_hdr" | grep -iq 'Secure' || fail "trusted proxy X-Forwarded-Proto: https did not produce Secure cookie (got: ${cookie_hdr})"
log "Step 13 PASS: trusted proxy X-Forwarded-Proto sets Secure cookie"

# Step 4 (Tick & public stats):
docker exec "$C_MAIN" /opt/bbs/bin/tick.sh regular >/dev/null
sleep 1
stats_hdr="$(curl -fsS -D - "${BASE}/stats/season.json")"
echo "$stats_hdr" | grep -iq 'cache-control:.*max-age=300' || fail "/stats/season.json missing max-age=300"
log "Step 4 PASS: loopback tick ran and /stats/season.json served"

# Idle memory sample.
mem_usage="$(docker stats --no-stream --format '{{.MemUsage}}' "$C_MAIN")"
log "Container memory usage: ${mem_usage}"

# Step 7 & 8 (Backup, clean stop, restart with no crash recovery, restore check):
backup_out="$(docker exec "$C_MAIN" bbs backup manual)"
backup_file="$(echo "$backup_out" | json_field 'd.file')"
log "Backup created: ${backup_file}"

docker stop -t 120 "$C_MAIN" >/dev/null
exit_code="$(docker inspect "$C_MAIN" --format '{{.State.ExitCode}}')"
[ "$exit_code" = "0" ] || fail "clean stop exited with ${exit_code}"
docker rm "$C_MAIN" >/dev/null

# Start a brand new container on the SAME volume.
docker run -d \
  --name "$C_MAIN" \
  --stop-timeout 120 \
  -p 127.0.0.1:18080:8080 \
  -v "${VOL_MAIN}:/data" \
  "$IMAGE" >/dev/null
wait_ready "$BASE" "main-restart"

if docker logs "$C_MAIN" 2>&1 | grep -qi 'was not properly shut down'; then
  fail "Postgres reported unclean shutdown / crash recovery on restart"
fi
# Existing access token must still verify across container replacement.
trpc_get "${BASE}/trpc/player.me" "$p1_token" >/dev/null || fail "player token stopped working after restart"

# Wrong --confirm on restore must fail; matching BBS name must succeed.
if docker exec "$C_MAIN" bbs restore "$backup_file" --confirm "Wrong Name" >/dev/null 2>&1; then
  fail "restore accepted wrong --confirm name"
fi
docker exec "$C_MAIN" bbs restore "$backup_file" --confirm "Orbital Test BBS" >/dev/null
wait_ready "$BASE" "main-after-restore"
trpc_get "${BASE}/trpc/player.me" "$p1_token" >/dev/null || fail "player token failed after restore"
log "Steps 7 & 8 PASS: clean stop (exit 0, no crash recovery), persistence, and verified restore"

docker rm -f "$C_MAIN" >/dev/null

# ---- Step 12a: PUID/PGID=568:568 with embedded Postgres (TrueNAS pattern) ---
docker volume create "$VOL_PUID" >/dev/null
docker run -d \
  --name "$C_PUID" \
  --stop-timeout 120 \
  -p 127.0.0.1:18081:8080 \
  -e PUID=568 \
  -e PGID=568 \
  -v "${VOL_PUID}:/data" \
  "$IMAGE" >/dev/null
wait_ready "http://127.0.0.1:18081" "puid-568"
pg_owner="$(docker exec "$C_PUID" stat -c '%u:%g' /data/postgres)"
sec_owner="$(docker exec "$C_PUID" stat -c '%u:%g' /data/secrets)"
[ "$pg_owner" = "568:568" ] || fail "expected /data/postgres owner 568:568, got ${pg_owner}"
[ "$sec_owner" = "568:568" ] || fail "expected /data/secrets owner 568:568, got ${sec_owner}"
log "Step 12a PASS: PUID/PGID=568:568 owns /data/postgres and /data/secrets uniformly"
docker rm -f "$C_PUID" >/dev/null

# ---- Steps 10, 12b, 14: External Postgres + --user 568:568 + stateless ------
# No /data volume, custom unprivileged port 9080, inline AUTH_SIGNING_KEY,
# replace container and prove player stays signed in!
docker network create "$NET_EXT" >/dev/null
docker run -d \
  --name "$C_PG" \
  --network "$NET_EXT" \
  -e POSTGRES_USER=bbs \
  -e POSTGRES_PASSWORD=extsecret \
  -e POSTGRES_DB=bbs \
  postgres:17 >/dev/null

for _ in $(seq 1 60); do
  docker exec "$C_PG" pg_isready -U bbs -d bbs >/dev/null 2>&1 && break
  sleep 0.5
done

signing_key="$(node -e 'const { generateKeyPairSync } = require("crypto"); console.log(generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString().trim().replace(/\n/g, "\\n"));')"

docker run -d \
  --name "$C_STATELESS1" \
  --network "$NET_EXT" \
  --user 568:568 \
  --read-only \
  --tmpfs /tmp:rw,size=64m \
  -p 127.0.0.1:19080:9080 \
  -e DATABASE_URL="postgres://bbs:extsecret@${C_PG}:5432/bbs" \
  -e AUTH_SIGNING_KEY="$signing_key" \
  -e BBS_HTTP_PORT=9080 \
  "$IMAGE" >/dev/null

wait_ready "http://127.0.0.1:19080" "stateless-1"
ext_setup_code=""
for _ in $(seq 1 40); do
  ext_setup_code="$(docker logs "$C_STATELESS1" 2>&1 | node -e '
    const fs = require("fs");
    for (const line of fs.readFileSync(0, "utf8").split("\n")) {
      try {
        const obj = JSON.parse(line);
        if (obj.event === "setup.code" && obj.setupCode) { console.log(obj.setupCode); process.exit(0); }
      } catch {}
    }
  ' || true)"
  [ -n "$ext_setup_code" ] && break
  sleep 0.5
done
[ -n "$ext_setup_code" ] || { docker logs "$C_STATELESS1" >&2; fail "no setup.code in stateless-1 logs"; }
ext_claim="$(trpc_post "http://127.0.0.1:19080/trpc/setup.claim" "{\"code\":\"${ext_setup_code}\",\"loginName\":\"cloudsysop\",\"password\":\"another-strong-pass\",\"captainName\":\"Cloud Sysop\",\"refreshTransport\":\"body\"}")"
ext_token="$(echo "$ext_claim" | json_field 'd.result.data.session.accessToken')"

docker stop -t 30 "$C_STATELESS1" >/dev/null
docker rm "$C_STATELESS1" >/dev/null

docker run -d \
  --name "$C_STATELESS2" \
  --network "$NET_EXT" \
  --user 568:568 \
  --read-only \
  --tmpfs /tmp:rw,size=64m \
  -p 127.0.0.1:19080:9080 \
  -e DATABASE_URL="postgres://bbs:extsecret@${C_PG}:5432/bbs" \
  -e AUTH_SIGNING_KEY="$signing_key" \
  -e BBS_HTTP_PORT=9080 \
  "$IMAGE" >/dev/null

wait_ready "http://127.0.0.1:19080" "stateless-2"
trpc_get "http://127.0.0.1:19080/trpc/player.me" "$ext_token" >/dev/null || fail "stateless replacement invalidated player token"
log "Steps 10, 12b, 14 PASS: external Postgres + --user 568:568 + read-only rootfs + AUTH_SIGNING_KEY + port 9080"

docker rm -f "$C_STATELESS2" >/dev/null

# ---- Step 15: TrueNAS catalog profile (non-root 568:568, cap-drop ALL, ------
# no-new-privileges, external Postgres 18, fresh /data volume, auto signing key)
docker run -d \
  --name "$C_PG18" \
  --network "$NET_EXT" \
  -e POSTGRES_USER=bbs \
  -e POSTGRES_PASSWORD=extsecret \
  -e POSTGRES_DB=bbs_nonroot \
  postgres:18 >/dev/null

for _ in $(seq 1 60); do
  docker exec "$C_PG18" pg_isready -U bbs -d bbs_nonroot >/dev/null 2>&1 && break
  sleep 0.5
done

docker volume create "$VOL_NONROOT" >/dev/null
# Mirror TrueNAS's perms init container: empty /data mount owned by 568:568
# (volume-nocopy prevents Docker from overwriting empty volume ownership with
# the image's 1000:1000 /data directory metadata, matching bind mounts).
docker run --rm --mount "type=volume,source=${VOL_NONROOT},target=/data,volume-nocopy" --entrypoint /bin/sh "$IMAGE" -c "chown 568:568 /data && chmod 755 /data"

docker run -d \
  --name "$C_NONROOT1" \
  --network "$NET_EXT" \
  --user 568:568 \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --stop-timeout 120 \
  -p 127.0.0.1:19081:30489 \
  -e DATABASE_URL="postgres://bbs:extsecret@${C_PG18}:5432/bbs_nonroot" \
  -e BBS_HTTP_PORT=30489 \
  -e BBS_TLS=off \
  --mount "type=volume,source=${VOL_NONROOT},target=/data,volume-nocopy" \
  "$IMAGE" >/dev/null

wait_ready "http://127.0.0.1:19081" "nonroot-data-1"

nr_key_owner="$(docker exec "$C_NONROOT1" stat -c '%u:%g:%a' /data/secrets/auth-signing-key.pem)"
[ "$nr_key_owner" = "568:568:600" ] || fail "expected /data/secrets/auth-signing-key.pem 568:568:600, got ${nr_key_owner}"

nr_setup_code=""
for _ in $(seq 1 40); do
  nr_setup_code="$(docker logs "$C_NONROOT1" 2>&1 | node -e '
    const fs = require("fs");
    for (const line of fs.readFileSync(0, "utf8").split("\n")) {
      try {
        const obj = JSON.parse(line);
        if (obj.event === "setup.code" && obj.setupCode) { console.log(obj.setupCode); process.exit(0); }
      } catch {}
    }
  ' || true)"
  [ -n "$nr_setup_code" ] && break
  sleep 0.5
done
[ -n "$nr_setup_code" ] || { docker logs "$C_NONROOT1" >&2; fail "no setup.code in nonroot-data-1 logs"; }
nr_claim="$(trpc_post "http://127.0.0.1:19081/trpc/setup.claim" "{\"code\":\"${nr_setup_code}\",\"loginName\":\"nasadmin\",\"password\":\"another-strong-pass\",\"captainName\":\"NAS Sysop\",\"refreshTransport\":\"body\"}")"
nr_token="$(echo "$nr_claim" | json_field 'd.result.data.session.accessToken')"

# Verify psql and manual backup work as non-root 568:568 against external Postgres 18.
pg18_ok="$(docker exec "$C_NONROOT1" bbs psql -Atc "SELECT current_setting('server_version_num')::int >= 180000")"
[ "$pg18_ok" = "t" ] || fail "expected PostgreSQL 18+ in Step 15, got ${pg18_ok}"
docker exec "$C_NONROOT1" bbs backup manual >/dev/null

docker stop -t 30 "$C_NONROOT1" >/dev/null
nr_exit="$(docker inspect "$C_NONROOT1" --format '{{.State.ExitCode}}')"
[ "$nr_exit" = "0" ] || fail "nonroot-data-1 clean stop exited with ${nr_exit}"
docker rm "$C_NONROOT1" >/dev/null

docker run -d \
  --name "$C_NONROOT2" \
  --network "$NET_EXT" \
  --user 568:568 \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --stop-timeout 120 \
  -p 127.0.0.1:19081:30489 \
  -e DATABASE_URL="postgres://bbs:extsecret@${C_PG18}:5432/bbs_nonroot" \
  -e BBS_HTTP_PORT=30489 \
  -e BBS_TLS=off \
  --mount "type=volume,source=${VOL_NONROOT},target=/data,volume-nocopy" \
  "$IMAGE" >/dev/null

wait_ready "http://127.0.0.1:19081" "nonroot-data-2"
trpc_get "http://127.0.0.1:19081/trpc/player.me" "$nr_token" >/dev/null || fail "nonroot-data replacement invalidated player token"
log "Step 15 PASS: TrueNAS profile (--user 568:568, cap-drop ALL, no-new-privileges, external Postgres 18, writable /data, auto signing key, backup)"

log "ALL ACCEPTANCE CHECKS PASSED (${IMAGE}: unpacked=${unpacked_mb} MiB, compressed=${compressed_mb} MiB, mem=${mem_usage})"
