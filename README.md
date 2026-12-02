# Big Bang Smugglers Community Edition (BBS CE)

A self-hosted, turn-based space trading, exploration, and combat BBS in a
single container image. Includes the game server (Fastify + tRPC + WebSockets),
background worker, embedded PostgreSQL 17 database, web client, admin console,
Caddy web server, and offline documentation.

## Quick start (Docker Compose)

```sh
docker compose -f deploy/selfhost/compose.yaml up -d
docker compose -f deploy/selfhost/compose.yaml logs -f bbs
```

Copy the one-time setup code from the `setup.code` log line, then open
`http://localhost:8080/admin/setup` to claim your server, name your BBS, and
create your first season.

Full installation instructions for Docker, TrueNAS SCALE (`PUID=568` /
`PGID=568`), reverse proxies, and external PostgreSQL deployments live in
`docs/selfhost/sysop/` and are served at `/docs/sysop/` on every running
instance.

## Building the container image from source

Everything needed to build the self-hosted container (including the player
guide snapshot) is included in this repository:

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

- **Sysop manual:** `docs/selfhost/sysop/` (also served at `/docs/sysop/`)
- **Game design reference:** `docs/selfhost/design/` (also served at `/docs/design/`)
- **Player guide:** `docs/guide-snapshot/` (also served at `/docs/guide/`)

## License and trademarks

- Source code is licensed under the GNU Affero General Public License v3.0
  (see `LICENSE`).
- The "Big Bang Smugglers" name and logo are reserved under `TRADEMARKS.md`.
- See `CONTRIBUTING.md` before opening a pull request and `SECURITY.md` to
  report vulnerabilities privately.
