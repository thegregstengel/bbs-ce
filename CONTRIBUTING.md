# Contributing to Big Bang Smugglers Community Edition

Thank you for your interest in contributing to Big Bang Smugglers Community Edition! Whether you are reporting a bug, improving the sysop documentation, or submitting a pull request, your help makes self-hosted BBS galaxies better for everyone.

## Ways to contribute

- **Report bugs:** Open a [Bug report](https://github.com/thegregstengel/bbs-ce/issues/new?template=bug_report.yml) with your image tag, host platform, reproduction steps, and relevant container logs.
- **Suggest improvements:** Open a [Feature request](https://github.com/thegregstengel/bbs-ce/issues/new?template=feature_request.yml) explaining the use case for players or sysops.
- **Improve documentation:** Fixes and clarifications to the Sysop Manual (`docs/selfhost/sysop/`) and Game Design docs (`docs/selfhost/design/`) are always welcome.
- **Submit code changes:** Fork the repository, build and test locally, and open a pull request against `main`.
- **Report security issues privately:** Do not open public issues for security vulnerabilities. Follow [`SECURITY.md`](SECURITY.md).

## Repository layout

- `apps/game`: Fastify 5 + tRPC v11 + WebSocket game server.
- `apps/worker`: Background worker for 4-hour world ticks and scheduled jobs.
- `apps/mobile`: Expo web client (`expo export --platform web`).
- `apps/admin`: Sysop admin console (Vite + React).
- `packages/domain`: Pure game logic (no I/O, ambient clocks, or ambient RNG).
- `packages/db`: Drizzle ORM schema and PostgreSQL migrations.
- `packages/contracts`: Shared tRPC procedures and Zod schemas.
- `deploy/selfhost`: All-in-one container image, `compose.yaml`, offline docs build, and end-to-end test suite.
- `docs/selfhost`: Sysop Manual and game design documentation.

## Development workflow

Requires Node.js 22+, `pnpm` 10+, and PostgreSQL 17.

1. Fork the repository and create a feature branch from `main`.
2. Install dependencies:
   ```sh
   pnpm install --frozen-lockfile
   ```
3. Make your change and add unit or integration tests covering the behavior:
   - Keep `packages/domain` pure (inject RNG and clocks rather than reading ambient state).
   - Keep `packages/contracts` changes additive so older clients continue to work.
   - Audit every admin mutation in `audit_log`.
4. Run the full verification suite locally before opening a pull request:
   ```sh
   pnpm build
   pnpm typecheck
   pnpm test
   ```
5. If you modify `deploy/selfhost/`, build the container image and run the end-to-end acceptance walk:
   ```sh
   docker buildx build -f deploy/selfhost/Dockerfile -t bbs-ce:local --load .
   ./deploy/selfhost/test/e2e.sh bbs-ce:local
   ```
6. If you modify `docs/selfhost/`, verify the offline documentation build:
   ```sh
   ./deploy/selfhost/docs-site/check.sh ./docs/guide-snapshot
   ```
7. Open a pull request against `main` with a clear summary of what changed and how you verified it.

## Pull request guidelines

- Keep pull requests focused on a single fix or feature.
- Write clear commit messages (conventional commit prefixes such as `feat:`, `fix:`, and `docs:` are encouraged).
- Ensure CI passes (`pnpm build`, `pnpm typecheck`, `pnpm test`).

## Contributor license agreement

Contributions accepted into Community Edition may also be included in the official hosted version of Big Bang Smugglers. By submitting a pull request, you agree to grant the project maintainer a perpetual, worldwide, non-exclusive, royalty-free license to use, modify, and redistribute your contribution under both AGPL-3.0 and proprietary terms.
