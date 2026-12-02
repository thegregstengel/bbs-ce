---
title: "Upgrades"
description: "Upgrade your self-hosted Big Bang Smugglers container safely and recover if a database migration fails."
weight: 90
---

Because all persistent state lives in `/data` (or your external PostgreSQL
database), upgrading Big Bang Smugglers means replacing the container with a
newer image tag.

## Standard upgrade procedure

1. **Optional manual backup:** Although the container takes an automatic
   pre-upgrade dump whenever migrations are pending, taking a quick manual
   backup first is good practice:
   ```sh
   docker exec bbs bbs backup manual
   ```
2. **Pull the new image and recreate the container:**
   ```sh
   docker compose pull
   docker compose up -d
   ```
3. **Verify readiness:** Watch logs until `/ready` returns HTTP `200`:
   ```sh
   docker compose logs -f bbs
   docker exec bbs bbs version
   docker exec bbs bbs status
   ```

Because `stop_grace_period: 120s` is configured, Docker stops the old
container cleanly before starting the new one, draining WebSocket sessions
and flushing PostgreSQL checkpoints with no crash recovery on boot.

## What happens automatically on upgrade

When the new container starts, the `migrate` startup step checks whether the
database is behind the new image's schema:

1. If backups are enabled and the database is non-empty, it writes a verified
   dump to `/data/backups/pre-upgrade/` before running any SQL.
2. It runs Drizzle migrations forward to the new schema version.
3. Only after migrations succeed do `game`, `worker`, and the scheduler start.

## If a migration fails

If a migration exits with an error:

- The container writes a marker at `${BBS_RUN_DIR}/upgrade-failed` and starts
  Caddy serving a plain HTTP `503` maintenance page instead of exposing a
  partially migrated API.
- `game` and `worker` do not start.
- Inspect the error in `docker compose logs bbs`.

To roll back to the previous version:

1. Pin your `compose.yaml` `image:` line back to the previous image tag (for
   example `ghcr.io/thegregstengel/bbs-ce:3.1.1`) and recreate the container:
   ```sh
   docker compose up -d
   ```
2. Restore the automatic pre-upgrade backup from `/data/backups/pre-upgrade/`:
   ```sh
   docker exec bbs ls -lt /data/backups/pre-upgrade/
   docker exec bbs bbs restore /data/backups/pre-upgrade/<file>.dump \
     --confirm "<Your BBS Name>"
   ```

See [Backups and restore](backups-and-restore.md) for restore details.
