/**
 * Ladder reachability — every gate the shipped catalogs impose must sit
 * INSIDE the shipped progression curve.
 *
 * Written after the Tesseract bug (2026-08-04): the catalog set
 * `drives.tesseract.minLevel = 100` against `curve.maxLevel = 50`, and
 * `repos/ship.ts` enforces the catalog gate — so the game's capstone drive
 * was literally unobtainable, by anyone, forever. Two gates guarded the same
 * door and nobody checked they agreed. `validateProgressionConfig` only
 * looks at its own `gates` array, so nothing caught the catalog side.
 *
 * These assertions are the missing half: a gate the curve cannot reach is a
 * config bug, and this suite fails the build on it.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROGRESSION_CONFIG,
  DEFAULT_SHIP_CATALOG,
  divisorForSeason,
  hullTierGate,
  levelForXp,
  paragonProgress,
  progressionPacing,
  validateProgressionConfigForWrite,
  xpForLevel,
} from "../index.js";

const curve = DEFAULT_PROGRESSION_CONFIG.curve;
const maxLevel = curve.maxLevel ?? Number.POSITIVE_INFINITY;
const maxXp = curve.maxLevel === null ? Number.POSITIVE_INFINITY : xpForLevel(curve.maxLevel, curve);

describe("every catalog gate fits the progression curve", () => {
  it("no DRIVE demands a level or an XP total past the curve's ceiling", () => {
    const drives = DEFAULT_SHIP_CATALOG.drives;
    // The bug that motivated this file: tesseract.minLevel was 100 vs a
    // maxLevel of 50 — a gate no player could ever clear.
    expect(drives.tesseract.minLevel).toBeLessThanOrEqual(maxLevel);
    expect(drives.warp.minXp).toBeLessThanOrEqual(maxXp);
    for (const gate of drives.starnav.xpGates) {
      expect(gate).toBeLessThanOrEqual(maxXp);
    }
  });

  it("no HULL demands more XP than the curve's ceiling grants", () => {
    for (const hull of DEFAULT_SHIP_CATALOG.classes) {
      // T7 is Legend-gated (W3 #379): past the cap BY DESIGN — its own test below.
      if (hullTierGate(DEFAULT_PROGRESSION_CONFIG, hull.tier).kind === "legend") continue;
      expect(hull.xpRequired).toBeLessThanOrEqual(maxXp);
      // …and the level that XP buys is inside the ladder too.
      expect(levelForXp(hull.xpRequired, curve)).toBeLessThanOrEqual(maxLevel);
    }
  });

  it("the tesseract's catalog gate AGREES with its progression gate", () => {
    // Two gates guard this door: the catalog check in repos/ship.ts and the
    // `upgrade/tesseract` progression gate in routers/ship.ts. When they
    // disagree the stricter one silently wins — which is exactly how the
    // drive became unobtainable. They must be the same number.
    const progressionGate = DEFAULT_PROGRESSION_CONFIG.gates.find(
      (g) => g.contentKind === "upgrade" && g.contentKey === "tesseract"
    );
    expect(progressionGate).toBeDefined();
    expect(DEFAULT_SHIP_CATALOG.drives.tesseract.minLevel).toBe(progressionGate!.minLevel);
    // The 100-ladder gate (2026-08-15). L40 on the old 50-cap ladder was 63%
    // of the way up it; L80 is the same fraction of the 100-ladder.
    expect(DEFAULT_SHIP_CATALOG.drives.tesseract.minLevel).toBe(80);
  });

  it("every HULL tier's XP gate AGREES with its ship_tier progression gate", () => {
    // Same two-gates-one-door hazard as the tesseract, times 45 hulls: the
    // catalog gates on absolute `xpRequired`, routers/ship.ts on the
    // `ship_tier` LEVEL gate, and the stricter silently wins. Which one is
    // stricter used to flip with the divisor. TIER_XP is now derived from
    // these gates — this asserts the derivation stays honest.
    for (const hull of DEFAULT_SHIP_CATALOG.classes) {
      if (hull.epic || hull.cost <= 0) continue; // grant-only chase hulls: ladder is the gate
      const gate = hullTierGate(DEFAULT_PROGRESSION_CONFIG, hull.tier);
      if (gate.kind === "legend") {
        // T7: the catalog XP is EXACTLY the least XP that holds Legend 5.
        expect(paragonProgress(hull.xpRequired, DEFAULT_PROGRESSION_CONFIG).rank).toBe(gate.rank);
        expect(paragonProgress(hull.xpRequired - 1, DEFAULT_PROGRESSION_CONFIG).rank).toBe(gate.rank - 1);
        continue;
      }
      const stored = DEFAULT_PROGRESSION_CONFIG.gates.find(
        (g) => g.contentKind === "ship_tier" && g.contentKey === String(hull.tier)
      );
      expect(levelForXp(hull.xpRequired, curve)).toBe(stored?.minLevel ?? 1);
    }
  });

  it("W3 #379: T6 is gated at L85 and T7 at Legend 5 — both above every existing gate", () => {
    expect(hullTierGate(DEFAULT_PROGRESSION_CONFIG, 6)).toEqual({ kind: "level", level: 85 });
    expect(hullTierGate(DEFAULT_PROGRESSION_CONFIG, 7)).toEqual({ kind: "legend", rank: 5, key: "hull.t7" });
    const maxExisting = Math.max(
      ...DEFAULT_PROGRESSION_CONFIG.gates.filter((g) => !(g.contentKind === "ship_tier" && g.contentKey === "6")).map((g) => g.minLevel)
    );
    expect(85).toBeGreaterThan(maxExisting);
  });

  it("the level cap is reachable inside the season the config claims", () => {
    // THE 100-ladder invariant: divisor is tuned per season so the cap lands
    // near the finish line. validateProgressionConfig enforces the
    // unreachable direction; this pins the shipped default's actual pacing.
    const { capSeasonFraction, gates } = progressionPacing(DEFAULT_PROGRESSION_CONFIG);
    expect(capSeasonFraction).toBeLessThanOrEqual(1);
    expect(capSeasonFraction).toBeGreaterThan(0.9);
    // …and the top gate is NOT crammed into the opening weeks, which is what
    // a 100 cap over the old gate levels would have done (top gate at 15%).
    const topGate = gates[gates.length - 1]!;
    expect(topGate.seasonFraction).toBeGreaterThan(0.5);
  });

  it("divisorForSeason keeps the ladder identical across season shapes", () => {
    // The whole point of the 100-ladder: a 30-day sprint and a 12-month grind
    // put every gate at the SAME fraction of their season.
    const sprint = { ...DEFAULT_PROGRESSION_CONFIG, referenceXpPerDay: 6_000, targetCompletionWeeks: 5 };
    const grind = { ...DEFAULT_PROGRESSION_CONFIG, referenceXpPerDay: 3_000, targetCompletionWeeks: 52 };
    for (const season of [sprint, grind]) {
      const divisor = divisorForSeason(season.referenceXpPerDay, season.targetCompletionWeeks, curve.maxLevel!);
      const tuned = { ...season, curve: { ...curve, divisor } };
      expect(validateProgressionConfigForWrite(tuned)).toEqual([]);
      const pacing = progressionPacing(tuned);
      expect(pacing.capSeasonFraction).toBeLessThanOrEqual(1);
      expect(pacing.capSeasonFraction).toBeGreaterThan(0.9);
      // Gate fractions match the shipped season's, gate for gate. Compared
      // RELATIVELY: divisorForSeason floors to an integer, so a long season's
      // divisor carries up to ~1% rounding slack. The invariant is "same
      // fraction of the season", not "same to N decimal places".
      const shipped = progressionPacing(DEFAULT_PROGRESSION_CONFIG);
      pacing.gates.forEach((g, i) => {
        const expected = shipped.gates[i]!.seasonFraction;
        expect(Math.abs(g.seasonFraction - expected) / expected).toBeLessThan(0.02);
      });
    }
  });

  it("a player at the curve's ceiling can actually install a tesseract", () => {
    const topLevel = levelForXp(maxXp, curve);
    expect(topLevel).toBe(curve.maxLevel);
    expect(topLevel).toBeGreaterThanOrEqual(DEFAULT_SHIP_CATALOG.drives.tesseract.minLevel);
  });
});
