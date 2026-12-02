---
title: "Troubleshooting"
description: "Diagnose and fix common issues with startup, permissions, reverse proxies, sessions, and backups."
weight: 110
---

Start every investigation with the container's built-in status command and
logs:

```sh
docker exec bbs bbs status
docker logs --tail 200 bbs
curl -i http://127.0.0.1:8080/ready
```

## `/ready` returns 503 or does not respond

- **Database still starting:** On first boot, embedded PostgreSQL initializes
  `/data/postgres` and applies schema migrations, which can take 10 to 20
  seconds on slower disks. Wait for `migrate` to finish in `docker logs bbs`.
- **External `DATABASE_URL` unreachable:** Verify the host, port, credentials,
  and Docker network connectivity from inside the container. Ensure the
  target database is PostgreSQL 17 and the role can create tables and
  schemas.
- **Failed migration holding page:** If `/ready` or `/` returns a `503`
  upgrade-failed maintenance page, inspect `docker logs bbs` for the SQL
  migration error and follow [Upgrades](upgrades.md) to roll back.

## Permission errors on `/data` (TrueNAS or bind mounts)

- **Embedded PostgreSQL mode:** Do **not** pass `--user` when using embedded
  PostgreSQL. Instead, let the container start with its default entrypoint
  and set `PUID` and `PGID` (for example `PUID=568` and `PGID=568` on
  TrueNAS SCALE). Initialization aligns ownership across `/data/postgres`,
  `/data/secrets`, and `/data/backups` before dropping privileges.
- **External PostgreSQL mode:** If you pass `--user <uid>:<gid>` and mount
  `/data`, ensure that UID/GID owns the mounted directory, or omit `/data`
  entirely and pass `AUTH_SIGNING_KEY` for stateless operation. See
  [Install](install.md).

## Players get signed out after refresh or behind a reverse proxy

- Confirm your reverse proxy sends `X-Forwarded-Proto: https` and
  `X-Forwarded-For` and that its IP address or subnet is listed in
  `BBS_TRUSTED_PROXIES`. Without a matching trusted proxy CIDR, Caddy strips
  untrusted forwarded headers and the server cannot mark session cookies as
  `Secure`.
- Confirm the signing key persists across restarts: either `/data/secrets` is
  on a persistent volume or you pass the same `AUTH_SIGNING_KEY` on every
  container start. Changing the signing key invalidates all existing tokens.

## Live updates, chat, or feed do not update in real time

Your reverse proxy is not forwarding WebSocket upgrades on `/trpc`. Verify
that `Upgrade` and `Connection: upgrade` headers are forwarded and that proxy
read timeouts are at least several minutes (for example `3600s` in Nginx).
See [TLS and proxies](tls-and-proxies.md).

## Locked out of the admin console

- **Forgot sysop password:** Issue a single-use reset code from the host
  shell:
  ```sh
  docker exec bbs bbs reset-password <your-login>
  ```
- **Need another owner account:** Promote an existing player account to
  `owner`:
  ```sh
  docker exec bbs bbs make-sysop <login>
  ```
- **Server still unclaimed and setup code lost:** Regenerate or print the
  setup code:
  ```sh
  docker exec bbs bbs setup-code
  ```

## Inspecting the database directly

Open an interactive `psql` session inside the container:

```sh
docker exec -it bbs bbs psql
```

Take a manual backup (`docker exec bbs bbs backup manual`) before running any
manual write queries.
