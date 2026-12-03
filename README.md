<p align="center">
  <img src="docs/assets/banner.png" alt="Big Bang Smugglers" width="600" />
</p>

<h1 align="center">Big Bang Smugglers Community Edition (BBS CE)</h1>

<p align="center">
  A self-hosted, turn-based space trading, exploration, and combat BBS in a single multi-arch container.
</p>

<p align="center">
  <a href="https://github.com/thegregstengel/bbs-ce/actions/workflows/ci.yml"><img src="https://github.com/thegregstengel/bbs-ce/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/thegregstengel/bbs-ce/pkgs/container/bbs-ce"><img src="https://img.shields.io/badge/ghcr.io-bbs--ce-blue?logo=docker" alt="GHCR Image" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-green" alt="License: AGPL-3.0" /></a>
  <a href="https://discord.gg/A52xxB2VT9"><img src="https://img.shields.io/badge/Discord-Join%20the%20community-5865F2?logo=discord&logoColor=white" alt="Discord" /></a>
</p>

---

Big Bang Smugglers Community Edition brings the classic BBS door-game experience to modern homelabs and VPS hosts. Spin up a private galaxy for friends, a Discord server, or your own community with zero cloud dependencies.

## Play the official hosted game

Want to jump straight into a live galaxy without running a server? Play the official hosted edition:

- **Website:** [bigbangsmugglers.com](https://bigbangsmugglers.com)
- **Play on the web:** [play.bigbangsmugglers.com](https://play.bigbangsmugglers.com)
- **Play on Android:** [Google Play Store](https://play.google.com/store/apps/details?id=com.bbsgames.bigbangsmugglers)
- **Community:** [Discord](https://discord.gg/A52xxB2VT9) | [Reddit (r/bigbangsmugglers)](https://www.reddit.com/r/bigbangsmugglers/)

## Screenshots

### Web client

| Navigation and STARNAV | Ship and combat |
| :---: | :---: |
| <img src="docs/assets/nav.png" alt="Sector navigation and STARNAV" width="320" /> | <img src="docs/assets/ship.png" alt="Ship stats and combat readiness" width="320" /> |

### Sysop admin console (`/admin/`)

<p align="center">
  <img src="docs/assets/admin.png" alt="Big Bang Smugglers admin console" width="840" />
</p>

### Built-in offline documentation (`/docs/`)

<p align="center">
  <img src="docs/assets/docs.png" alt="Built-in offline documentation" width="840" />
</p>

## What is included

Everything runs inside one multi-arch container image (`linux/amd64` and `linux/arm64`):

- **Game server:** Fastify, tRPC, and WebSockets.
- **World-tick worker:** Automated 4-hour universe cycles, economy updates, and scheduled maintenance.
- **Embedded PostgreSQL 17:** Managed automatically on `/data`, or connect your own external Postgres instance via `DATABASE_URL`.
- **Built-in local accounts:** No Firebase or external identity provider required, plus a first-run setup wizard to claim your sysop account.
- **Web client and admin console:** Served behind Caddy with optional automatic HTTPS (Let's Encrypt) or reverse-proxy mode.
- **Automated backups and offline docs:** Scheduled database dumps plus the Player's Guide, Sysop Manual, and system design docs served right at `/docs/`.

## Quick start

### Option 1: Docker Compose (recommended)

Clone this repository or download [`deploy/selfhost/compose.yaml`](deploy/selfhost/compose.yaml), then start the stack:

```sh
docker compose -f deploy/selfhost/compose.yaml up -d
docker compose -f deploy/selfhost/compose.yaml logs -f bbs
```

### Option 2: Single `docker run`

```sh
docker run -d \
  --name bbs \
  --restart unless-stopped \
  --stop-timeout 120 \
  -p 8080:8080 \
  -v bbs-data:/data \
  ghcr.io/thegregstengel/bbs-ce:latest

docker logs -f bbs
```

### Claim your BBS

1. Copy the one-time setup code printed on the `setup.code` log line.
2. Open `http://localhost:8080/admin/setup` in your browser.
3. Claim your sysop account, name your BBS, choose open or invite-only sign-ups, and create your first season.

For TrueNAS SCALE (`PUID=568` and `PGID=568`), reverse proxies (Caddy, Nginx, Traefik, Cloudflare Tunnel), automatic Let's Encrypt HTTPS, backups, and external PostgreSQL setups, see the Sysop Manual in [`docs/selfhost/sysop/`](docs/selfhost/sysop/) or at `/docs/sysop/` on your running instance.

## Building the container image from source

Everything needed to build the self-hosted container, including the player guide snapshot, is included in this repository:

```sh
docker buildx build -f deploy/selfhost/Dockerfile -t bbs-ce:local --load .
```

Run the automated end-to-end acceptance walk against your built image:

```sh
./deploy/selfhost/test/e2e.sh bbs-ce:local
```

## Local development

Requires Node.js 22+, `pnpm` 10+, and PostgreSQL 17:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test
```

## Documentation

- **Sysop manual:** [`docs/selfhost/sysop/`](docs/selfhost/sysop/) (served at `/docs/sysop/`)
- **Game design reference:** [`docs/selfhost/design/`](docs/selfhost/design/) (served at `/docs/design/`)
- **Player guide:** [`docs/guide-snapshot/`](docs/guide-snapshot/) (served at `/docs/guide/`)

## Contributing

Bug reports, documentation improvements, and pull requests are welcome!

- Read [`CONTRIBUTING.md`](CONTRIBUTING.md) for local setup, coding guidelines, testing requirements, and the contributor license agreement.
- Open an issue using the [issue templates](https://github.com/thegregstengel/bbs-ce/issues/new/choose) to report a bug or suggest a feature.
- Join the [Discord server](https://discord.gg/A52xxB2VT9) to chat with other sysops and players.

## License, trademarks, and security

- **License:** Source code is licensed under the GNU Affero General Public License v3.0. See [`LICENSE`](LICENSE).
- **Trademarks:** The "Big Bang Smugglers" name and logo are reserved under [`TRADEMARKS.md`](TRADEMARKS.md).
- **Security:** Report vulnerabilities privately by following [`SECURITY.md`](SECURITY.md).
