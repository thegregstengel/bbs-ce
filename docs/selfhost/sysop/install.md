---
title: "Install"
description: "Install and start the self-hosted Big Bang Smugglers container with Docker Compose, TrueNAS SCALE, or an external PostgreSQL database."
weight: 10
---

Big Bang Smugglers ships as a single container image that includes the game
API, background worker, embedded PostgreSQL 17 database, web client, admin
console, Caddy web server, and this offline documentation.

## Requirements

- **Host:** Linux, macOS, or a NAS running Docker Engine (or any OCI runtime)
  on `amd64` (`x86_64`) or `arm64` (`aarch64`).
- **Memory:** At least 512 MiB of available RAM for a small galaxy (around
  335 MiB idle with embedded PostgreSQL). Allocate 1 GiB or more for medium
  or large galaxies.
- **Storage:** One persistent volume mounted at `/data` (at least 2 GiB free
  for the database, automatic rolling backups, and TLS state).
- **Network:** One TCP port for HTTP (default `8080`), plus a second port for
  HTTPS (default `8443`) if the container terminates TLS directly.

## Quick start with Docker Compose

Create a directory for your server and save the following file as
`compose.yaml`:

```yaml
services:
  bbs:
    image: ghcr.io/thegregstengel/bbs-ce:3
    container_name: bbs
    restart: unless-stopped
    stop_grace_period: 120s
    ports:
      - "8080:8080"
    environment:
      PUID: "1000"
      PGID: "1000"
    volumes:
      - bbs-data:/data

volumes:
  bbs-data:
```

Start the server and watch the startup logs for the one-time setup code:

```sh
docker compose up -d
docker compose logs -f bbs
```

Wait until `/ready` returns HTTP `200`, then continue to
[First run](first-run.md) to claim your server at `/admin/setup`.

Keep `stop_grace_period: 120s` (or `--stop-timeout 120` with `docker run`).
This gives the game server time to drain WebSocket connections and lets
embedded PostgreSQL flush checkpoints cleanly on shutdown.

## Running on TrueNAS SCALE

On TrueNAS SCALE, map a host dataset to `/data` and set `PUID` and `PGID` to
match the `apps` user (`568:568`):

```yaml
services:
  bbs:
    image: ghcr.io/thegregstengel/bbs-ce:3
    container_name: bbs
    restart: unless-stopped
    stop_grace_period: 120s
    ports:
      - "8080:8080"
    environment:
      PUID: "568"
      PGID: "568"
      BBS_DOMAIN: "bbs.example.com"
      BBS_TLS: "off"
      BBS_TRUSTED_PROXIES: "10.0.0.0/8,172.16.0.0/12,192.168.0.0/16"
    volumes:
      - /mnt/pool/apps/bbs:/data
```

When using the embedded database, leave the container's runtime user at its
default so initialization can align ownership of `/data/postgres`,
`/data/secrets`, and `/data/backups` to `PUID:PGID` before dropping privileges
for every service process. All files written to `/data` are owned uniformly by
`568:568`.

Point your TrueNAS reverse proxy (such as Nginx Proxy Manager, Traefik, or
Caddy) at port `8080` and enable WebSocket support. See
[TLS and proxies](tls-and-proxies.md) for proxy headers.

## Running with an external PostgreSQL database

For managed platforms such as AWS ECS, Kubernetes, or a shared PostgreSQL 17
host, supply `DATABASE_URL` and an inline `AUTH_SIGNING_KEY`. Setting
`DATABASE_URL` disables embedded PostgreSQL automatically and lets the
container run completely stateless with an arbitrary non-root `--user` and a
read-only root filesystem.

Generate a persistent Ed25519 signing key in PKCS#8 PEM format once and store
it in your secret manager (encode newlines as literal `\n` when passing as a
single-line environment variable):

```sh
openssl genpkey -algorithm ED25519 -out auth-signing-key.pem
```

Run the container without a `/data` volume:

```sh
docker run -d \
  --name bbs \
  --user 568:568 \
  --read-only \
  --tmpfs /tmp:rw,size=64m \
  --stop-timeout 120 \
  -p 8080:8080 \
  -e DATABASE_URL="postgres://bbs:password@db.internal:5432/bbs" \
  -e AUTH_SIGNING_KEY="$(awk '{printf "%s\\n", $0}' auth-signing-key.pem)" \
  -e BBS_DOMAIN="bbs.example.com" \
  -e BBS_TLS="off" \
  -e BBS_TRUSTED_PROXIES="10.0.0.0/8" \
  ghcr.io/thegregstengel/bbs-ce:3
```

In this mode:

- Store `AUTH_SIGNING_KEY` securely so player sessions remain valid across
  container replacements.
- Automated in-container backups default to `off` when `/data/backups` is not
  mounted; rely on your managed database's automated snapshots and point-in-time
  recovery instead.
- Use PostgreSQL 17 and grant the configured user ownership of the target
  database (or permission to create schemas `public`, `drizzle`, and `pgboss`).
