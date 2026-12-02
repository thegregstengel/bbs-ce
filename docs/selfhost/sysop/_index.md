---
title: "Sysop manual"
description: "Install, configure, operate, and back up your self-hosted Big Bang Smugglers server."
---

This manual ships inside the server container image, so it always matches the
version you run. Use it to install Big Bang Smugglers, claim your server,
configure TLS or a reverse proxy, manage players and seasons, and handle
backups and upgrades.

## Guide contents

- [Install](install.md): Requirements, Docker Compose quick start, TrueNAS
  SCALE setup, and external PostgreSQL deployments.
- [First run](first-run.md): Claim your server with the one-time setup code,
  name your BBS, create the first season, or automate setup with environment
  variables.
- [Settings reference](settings.md): Every environment variable, default
  value, container path, and `bbs` CLI command.
- [TLS and proxies](tls-and-proxies.md): Built-in automatic HTTPS, internal
  certificates, and running behind Nginx, Caddy, Traefik, TrueNAS, or a
  Cloudflare Tunnel.
- [Accounts and resets](accounts-and-resets.md): Sign-up policies, invite
  codes, password reset codes, lockouts, and sysop roles.
- [Running seasons](seasons.md): Creating, scheduling, and ending seasons,
  world ticks, and public season stats.
- [Console tour](console-tour.md): Overview of every page in `/admin/` and
  operator permission levels.
- [Backups and restore](backups-and-restore.md): Automatic rolling backups,
  manual dumps, off-box copies, and verified restores.
- [Upgrades](upgrades.md): Updating the container image safely and recovering
  from a failed migration.
- [Your players' data](players-data.md): What your server stores, account
  deletion, and retention responsibilities.
- [Troubleshooting](troubleshooting.md): Common startup, proxy, permission,
  and database checks.
