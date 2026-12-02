# Contributing to Big Bang Smugglers Community Edition

Thank you for your interest in contributing to Big Bang Smugglers Community
Edition.

## Development workflow

1. Fork the repository and create a branch from `main`.
2. Make your change and add unit or integration tests covering the behavior.
3. Run the verification suite locally before opening a pull request:
   ```sh
   pnpm build
   pnpm typecheck
   pnpm test
   ```
4. If you change `deploy/selfhost/`, also build the image and run
   `./deploy/selfhost/test/e2e.sh`.
5. If you change `docs/selfhost/`, verify the offline docs build with
   `./deploy/selfhost/docs-site/check.sh ./docs/guide-snapshot`.

## Contributor license agreement

Contributions accepted into Community Edition may also be included in the
official hosted version of Big Bang Smugglers. By submitting a pull request,
you agree to grant the project maintainer a perpetual, worldwide,
non-exclusive, royalty-free license to use, modify, and redistribute your
contribution under both AGPL-3.0 and proprietary terms.
