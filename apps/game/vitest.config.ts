import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // Prunes stale test galaxies (>1h) before the run — the local shared
    // Postgres accumulated one ACTIVE galaxy per integration world and the
    // every-active-galaxy suites started timing out past ~10k. No-op on CI.
    globalSetup: ["src/__tests__/vitest.global-setup.ts"],
    // Parallel files over the shared Postgres are SAFE — the months of
    // "impossible" cross-suite flakes were one unscoped UPDATE in the M1
    // harness (a .where swallowed into a trailing comment, rewriting every
    // player row; found via a sector-change audit trigger, task #43).
    // Parallel cuts the wall clock ~2.5×; keep world ids random-suffixed and
    // every write player/galaxy-scoped and this stays true.
    fileParallelism: true,
  },
});
