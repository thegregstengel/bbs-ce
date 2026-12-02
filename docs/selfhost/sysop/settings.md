---
title: "Settings reference"
description: "Complete reference of environment variables, container paths, network ports, and operator CLI commands."
weight: 30
---

Configure the self-hosted container exclusively through environment variables
and the admin console. Do not hand-edit files inside the container image.

## Environment variables

### Network, TLS, and proxies

| Variable | Default | Description |
|---|---|---|
| `BBS_DOMAIN` | unset | Public hostname (for example `bbs.example.com`). Enables automatic HTTPS when `BBS_TLS` is not `off`. |
| `BBS_TLS` | `auto` | TLS mode when `BBS_DOMAIN` is set: `auto` (Let's Encrypt), `internal` (Caddy local CA), or `off` (plain HTTP behind your own reverse proxy). |
| `BBS_ACME_EMAIL` | unset | Contact email for Let's Encrypt certificate notices when `BBS_TLS=auto`. |
| `BBS_HTTP_PORT` | `8080` | HTTP port Caddy listens on inside the container. |
| `BBS_HTTPS_PORT` | `8443` | HTTPS port Caddy listens on inside the container when TLS is enabled. |
| `BBS_TRUSTED_PROXIES` | unset | Comma-separated list of reverse proxy IP addresses or CIDRs trusted for `X-Forwarded-For` and `X-Forwarded-Proto` (for example `10.0.0.0/8,172.16.0.0/12,192.168.0.0/16`). |

### Storage, user, and database

| Variable | Default | Description |
|---|---|---|
| `PUID` | `1000` | Numeric user ID that owns `/data` files and runs all processes when starting as root (embedded Postgres mode). |
| `PGID` | `1000` | Numeric group ID that owns `/data` files and runs all processes when starting as root. |
| `DATABASE_URL` | embedded | External PostgreSQL 17 connection string (`postgres://user:pass@host:5432/db`). When set, embedded PostgreSQL is disabled. |
| `AUTH_SIGNING_KEY` | unset | Inline Ed25519 PKCS#8 PEM private key for signing session tokens (encode line breaks as `\n`). Takes precedence over `AUTH_SIGNING_KEY_FILE`. |
| `AUTH_SIGNING_KEY_FILE` | `/data/secrets/auth-signing-key.pem` | Path to a PEM file holding the Ed25519 signing key. Generated automatically on first boot when `/data` is writable. |
| `PUBLIC_STATS_DIR` | `/data/stats` | Directory where the worker writes `season.json` and `stats.json` served at `/stats/`. Falls back to `${BBS_RUN_DIR}/stats` in stateless mode. |

### Backups

| Variable | Default | Description |
|---|---|---|
| `BBS_BACKUPS` | `on` (embedded) / `off` (stateless external) | Set to `off` to disable scheduled `pg_dump` backups and pre-upgrade dumps inside the container. |
| `BBS_BACKUP_DIR` | `/data/backups` | Destination directory for `hourly`, `daily`, `pre-upgrade`, and `manual` dumps. |
| `BBS_BACKUP_KEEP_HOURLY` | `48` | Number of hourly backups retained. |
| `BBS_BACKUP_KEEP_DAILY` | `14` | Number of daily backups retained. |

### Unattended first-boot setup

| Variable | Default | Description |
|---|---|---|
| `BBS_SYSOP_LOGIN` | unset | Login name for the initial `owner` account. Requires `BBS_SYSOP_PASSWORD_FILE`. |
| `BBS_SYSOP_PASSWORD_FILE` | unset | Path to a file containing the initial sysop password. |
| `BBS_NAME` | unset | Initial BBS name for the global `site` config. |
| `BBS_FIRST_SEASON_NAME` | unset | Initial season name (3 to 64 characters). |
| `BBS_FIRST_SEASON_SIZE` | `small` | `small`, `medium`, `large`, or an integer sector count (`20` to `65536`). |
| `BBS_FIRST_SEASON_DAYS` | unset (open-ended) | Optional season duration in days (`1` to `365`). |

### Internal loopback ports

The container runs `game` on `127.0.0.1:18080` (`BBS_GAME_PORT`) and `worker`
on `127.0.0.1:18081` (`BBS_WORKER_PORT`). Neither port is exposed outside the
container; Caddy proxies `/trpc/*`, `/health`, `/ready`, `/csp-report`, and
`/bbs-config.js` to `game`.

## Container paths

| Path | Purpose |
|---|---|
| `/data/postgres` | Embedded PostgreSQL 17 data directory. |
| `/data/secrets` | Auto-generated embedded DB passwords and Ed25519 signing key (`0600`). |
| `/data/backups` | Rolling `hourly/`, `daily/`, `pre-upgrade/`, and `manual/` custom-format PostgreSQL dumps. |
| `/data/caddy` | Caddy certificate storage when built-in TLS is enabled. |
| `/data/stats` | Public season stats JSON files written by the worker. |
| `/srv/web`, `/srv/console`, `/srv/docs` | Read-only static assets bundled in the image. |

## Operator CLI (`bbs`)

Run operator commands against a running container with `docker exec`:

| Command | Action |
|---|---|
| `docker exec bbs bbs status` | Show claim status, database connectivity, active season, and player counts. |
| `docker exec bbs bbs version` | Print the running server version. |
| `docker exec bbs bbs setup-code` | Print or issue the one-time setup code while unclaimed. |
| `docker exec bbs bbs reset-password <login>` | Issue a single-use password reset code for a local account. |
| `docker exec bbs bbs make-sysop <login>` | Grant the `owner` role to an existing local account. |
| `docker exec bbs bbs backup [hourly\|daily\|manual]` | Run an immediate verified backup (defaults to `manual`). |
| `docker exec bbs bbs restore <file> --confirm "<name>"` | Restore a verified backup after confirming the current BBS name. |
| `docker exec -it bbs bbs psql` | Open an interactive `psql` shell connected to the BBS database. |
