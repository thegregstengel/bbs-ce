---
title: "Your players' data"
description: "What a self-hosted Big Bang Smugglers server stores about players, and your responsibilities as sysop."
weight: 100
---

When you run a self-hosted BBS, you are the sole operator and custodian of
your players' data. The self-hosted container sends zero telemetry, analytics,
or account data to any external service.

## What the server stores

- **Account credentials:** Login name, a salted `scrypt` password hash,
  account status timestamps, and active refresh session hashes (raw passwords
  and raw refresh tokens are never stored).
- **Gameplay state:** Captain display names, ships, cargo, sectors visited,
  corporation memberships, in-game messages, hails, feed events, and season
  history.
- **Operational logs:** Container stdout logs (which include client IP
  addresses when rate limiting or request logging runs) and the admin audit
  log.
- **No required personal data:** Built-in local accounts do not require an
  email address, phone number, or real name.

## Account deletion

Players can delete their own accounts from the in-game Settings screen.
Account deletion removes the local account credentials and active sessions
immediately. Deleted account data remains inside older database backup files
until those rolling backups age out according to your retention policy
(default 48 hours for hourly dumps and 14 days for daily dumps).

## Your responsibilities as sysop

- **Serve over HTTPS** whenever players connect over the public internet or
  an untrusted network. See [TLS and proxies](tls-and-proxies.md).
- **Protect `/data/secrets` and backups:** Restrict filesystem permissions on
  your host volume and encrypt any off-box backup copies.
- **Set clear expectations:** Use the **Site** page's sysop contact field and
  MOTD so players know who operates the server, how to reach you for a
  password reset, and how long you retain backups.
- **Follow applicable local rules:** If you open your server to the public,
  make sure your retention and moderation practices match any privacy laws
  that apply where you and your players live.
