---
title: "First run"
description: "Claim your server with the one-time setup code, configure your BBS identity, create the first season, or run unattended setup."
weight: 20
---

Until a sysop claims the server, new player sign-ups are closed and players
visiting the game see a message that the BBS is still being set up.

## 1. Find the one-time setup code

On first boot with an empty database, the container logs a JSON event named
`setup.code` containing a one-time setup code:

```sh
docker logs bbs | grep setup.code
```

If the logs have scrolled past or the code has expired, print or regenerate
the code from a shell on the host:

```sh
docker exec bbs bbs setup-code
```

The setup code works once and stops working as soon as an owner account exists.

## 2. Claim the server in the setup wizard

Open `http://<your-host>:8080/admin/setup` (or your configured HTTPS domain)
in a browser and complete the three wizard steps:

1. **Claim the server:** Enter the setup code and create your sysop account
   with a login name (3 to 24 characters), a password (at least 10
   characters), and a captain name. This account receives the `owner` role.
2. **Name your BBS:** Set the BBS name, optional sysop contact address,
   message of the day (MOTD), and sign-up policy (`open`, `invite`, or
   `closed`). You can change all of these later on the **Site** page of the
   admin console.
3. **Create your first season:** Choose a season name, galaxy size preset
   (`small`, `medium`, or `large`), PvP setting, and optional season length.
   Small galaxies generate immediately; larger galaxies (over 5,000 sectors)
   generate in the background worker while the web client displays a building
   status screen.

Once the first season is active and your sign-up policy allows registrations,
players can open `/` and create accounts.

## Unattended setup with environment variables

If you provision servers from scripts, Ansible, or Terraform, you can pass the
wizard's answers as environment variables on first boot. Each setting applies
**once** and never overwrites an existing owner, site configuration, or season:

| Variable | Effect |
|---|---|
| `BBS_SYSOP_LOGIN` | Login name for the initial `owner` account (initial captain name is `Sysop`). |
| `BBS_SYSOP_PASSWORD_FILE` | Path to a file (such as a Docker secret) containing the sysop password. There is intentionally no plain-text `BBS_SYSOP_PASSWORD` variable. |
| `BBS_NAME` | Initial BBS name stored in the global `site` config. |
| `BBS_FIRST_SEASON_NAME` | Name of the first season (3 to 64 characters). |
| `BBS_FIRST_SEASON_SIZE` | `small`, `medium`, `large`, or an integer sector count from `20` to `65536`. Defaults to `small`. |
| `BBS_FIRST_SEASON_DAYS` | Season length in days (`1` to `365`). Omit for an open-ended season. |

An invalid unattended variable logs a warning and leaves that step for the
setup wizard instead of crash-looping the container.
