/**
 * Guardrail: both release builders must build workspace `dist/` before
 * bundling the app.
 *
 * The mobile bundle takes RUNTIME imports from workspace packages (e.g.
 * `feedSeverityFor` from @bbs/domain). Metro resolves those through the
 * package's `main`, which points into `dist/` — so on a fresh checkout,
 * where no dist exists, bundling dies with:
 *
 *   Unable to resolve module `@bbs/domain` ... this package itself
 *   specifies a `main` module field that could not be resolved
 *
 * This cost three separate failures in one day, each on a different
 * builder and each invisible until that builder ran:
 *   1. GitHub Actions web export  → fixed in deploy.yml (#205)
 *   2. the browser bundle itself  → a different bug, fixed in #206
 *   3. the EAS Android build      → fixed with eas-build-post-install (#208)
 *
 * Nothing linked those two build steps to the imports that need them, so
 * deleting either one would break a release with no local signal. These
 * assertions are that link. They are deliberately about the STEP EXISTING,
 * not its exact wording — a different-but-equivalent command should pass.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(__dirname, "..", "..", "..", "..");

describe("release builders build workspace dist before bundling", () => {
  it("EAS runs a workspace build via eas-build-post-install", () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "apps/mobile/package.json"), "utf8"));
    const hook: string | undefined = pkg.scripts?.["eas-build-post-install"];

    expect(
      hook,
      "EAS builds from a fresh checkout with no packages/*/dist. Without this hook the " +
        "Android JS bundle fails to resolve @bbs/domain. See #208."
    ).toBeTruthy();
    // turbo, not `pnpm --filter`: only turbo orders domain → db → contracts.
    expect(hook).toContain("turbo");
    expect(hook).toContain("build");
  });

  it("the deploy workflow builds workspace dist before every expo export", () => {
    const workflow = readFileSync(join(REPO_ROOT, ".github/workflows/deploy.yml"), "utf8");
    const exportSteps = workflow.split("\n").filter((line) => line.includes("expo export"));
    const buildSteps = workflow.split("\n").filter((line) => line.includes("turbo run build"));

    expect(exportSteps.length, "expected the staging and prod web-export steps").toBeGreaterThanOrEqual(2);
    expect(
      buildSteps.length,
      "every `expo export` job needs a workspace build ahead of it — staging AND prod. " +
        "The prod job had the same gap as staging and would have failed identically on promote. See #205."
    ).toBeGreaterThanOrEqual(exportSteps.length);
  });
});
