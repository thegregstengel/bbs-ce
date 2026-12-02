/**
 * Season-pacing telemetry — the structural half.
 *
 * `players.xp` is a running total with no history, so an XP award that is not
 * recorded into `xp_daily` at the moment it happens is unattributable FOREVER
 * (100-ladder proposal, 2026-08-15 — the divisor is tuned per season, and
 * tuning without measurement is guessing). There is no backfill.
 *
 * The hazard is a new faucet: someone adds an XP award in a year's time,
 * copies a neighbouring `applyXpGain` call, and never learns this table
 * exists. Nothing at runtime would complain — the XP lands, the level moves,
 * and only the pacing data is quietly wrong.
 *
 * So this scans the source: every file that GRANTS xp must also RECORD it.
 * A grep-shaped test is unusual, but the alternative is a comment, and the
 * repo already lost the tesseract to "two gates and a comment".
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * BOTH roots that award XP (2026-08-16 review, finding 5): the original scan
 * covered apps/game/src only, so a faucet added in @bbs/jobs — the recorder's
 * own home, where the events/mission faucets already live — would have
 * escaped the guard entirely.
 */
const ROOTS = [
  join(import.meta.dirname, ".."),
  join(import.meta.dirname, "..", "..", "..", "..", "packages", "jobs", "src"),
];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "__tests__" || entry === "node_modules") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
}

/** The two ways XP is granted: the game's helper and the domain primitive. */
const GRANTS = /\b(applyXpGain|awardXp)\s*\(/;
const RECORDS = /\brecordXpDaily\s*\(/;

describe("every XP faucet records its award", () => {
  const files = ROOTS.flatMap(sourceFiles).filter(
    // util/xp.ts and xp-telemetry.ts ARE the award/record machinery.
    (f) => !f.endsWith("util/xp.ts") && !f.endsWith("xp-telemetry.ts")
  );

  it("finds the faucets at all (guards against the scan silently matching nothing)", () => {
    const granting = files.filter((f) => GRANTS.test(readFileSync(f, "utf8")));
    // If this drops to zero the regex rotted and every assertion below passes
    // vacuously — which is worse than a failing test.
    expect(granting.length).toBeGreaterThanOrEqual(5);
  });

  it("no file grants XP without recording it into xp_daily", () => {
    const offenders = files.filter((f) => {
      const src = readFileSync(f, "utf8");
      return GRANTS.test(src) && !RECORDS.test(src);
    });
    expect(offenders).toEqual([]);
  });
});
