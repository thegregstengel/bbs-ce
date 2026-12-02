---
title: "Backups and restore"
description: "Understand automatic rolling backups, run manual backups, copy dumps off-box, and verify or restore a backup."
weight: 80
---

Every database backup uses PostgreSQL custom format (`pg_dump --format=custom`)
and is verified with `pg_restore --list` immediately after creation. A dump
file is only moved into place after verification succeeds.

## Automatic backup schedule

When running with embedded PostgreSQL (or with a writable `/data/backups`
directory and `BBS_BACKUPS` not set to `off`), `supercronic` creates rolling
backups automatically:

| Tier | Schedule (UTC) | Directory | Default retention |
|---|---|---|---|
| **Hourly** | `17 * * * *` (minute 17 every hour) | `/data/backups/hourly/` | 48 files (`BBS_BACKUP_KEEP_HOURLY`) |
| **Daily** | `30 2 * * *` (02:30 daily) | `/data/backups/daily/` | 14 files (`BBS_BACKUP_KEEP_DAILY`) |
| **Pre-upgrade** | Automatically before pending schema migrations | `/data/backups/pre-upgrade/` | 3 files |
| **Manual** | On demand via `bbs backup` | `/data/backups/manual/` | Kept until you delete them |

## Taking a manual backup

Create an on-demand backup before major config changes or hardware work:

```sh
docker exec bbs bbs backup manual
```

The command prints a JSON line with the exact dump path and byte size.

## Keeping off-box copies

In-container backups protect against accidental changes or failed upgrades,
not against host disk failure. Copy two directories off the server regularly
(for example via `rsync`, `restic`, or TrueNAS Cloud Sync):

1. `/data/backups/daily/` (the verified PostgreSQL dumps)
2. `/data/secrets/auth-signing-key.pem` (optional, if you want active player
   sessions to survive a full host rebuild; if omitted, players simply sign
   in again)

Do not copy `/data/postgres` directly while PostgreSQL is running. Always
back up the verified `.dump` files in `/data/backups/`.

## Restoring a backup

Restoring replaces the entire live database. To guard against mistakes,
`bbs restore` requires you to pass your current BBS name with `--confirm`
(if your BBS has not been named yet, pass `--confirm "bbs"`):

```sh
docker exec bbs bbs restore /data/backups/daily/bbs-20261125T023000Z.dump \
  --confirm "My Orbital BBS"
```

During a restore, the container:

1. Verifies the archive with `pg_restore --list` before touching live data.
2. Stops the `game` and `worker` services cleanly while keeping PostgreSQL up.
3. Drops and recreates the `public`, `drizzle`, and `pgboss` schemas and
   imports the archive with `--exit-on-error`.
4. Runs database migrations idempotently in case the dump came from an older
   release.
5. Restarts `game` and `worker`.

Check `docker exec bbs bbs status` and `/ready` after the restore completes.

## External PostgreSQL backups

When you run with an external `DATABASE_URL` and no writable `/data/backups`
directory, in-container backups default to `off`. Use your PostgreSQL
provider's native snapshots and point-in-time recovery (PITR), or mount a
writable `/data/backups` volume and set `BBS_BACKUPS=on`.
