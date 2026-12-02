/**
 * Per-season pacing — the property the 100-ladder is FOR.
 *
 * A 30-day sprint and a 12-month grind must present the same content spine:
 * the same level for T5 hulls, the same level for the Tesseract, each arriving
 * at the same fraction of its own season. Only the pace differs.
 *
 * That works because `xpForLevel(L) = (L-1)² × divisor`, so a gate's share of
 * the ladder — `(L-1)²/(maxLevel-1)²` — has no divisor in it. These tests pin
 * that identity against real season shapes, including the short ones where an
 * integer divisor used to fail outright.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROGRESSION_CONFIG,
  DEFAULT_SHIP_CATALOG,
  deriveCatalogGatesForCurve,
  gateFor,
  divisorForSeason,
  hullTierBlockReason,
  hullTierGate,
  hullTierGateXp,
  levelForXp,
  paragonProgress,
  progressionPacing,
  validateProgressionConfig,
  validateProgressionConfigForWrite,
  validateProgressionPacing,
  xpForLevel,
} from "../index.js";

const CAP = DEFAULT_PROGRESSION_CONFIG.curve.maxLevel!;

/** Reference season shapes: parallel seasons of very different lengths. */
const SEASONS = [
  { name: "30-day sprint, hot", days: 30, xpPerDay: 6_000 },
  { name: "90-day sprint", days: 90, xpPerDay: 6_000 },
  { name: "12-week reference", days: 84, xpPerDay: 4_500 },
  { name: "6-month grind", days: 182, xpPerDay: 3_000 },
  { name: "12-month grind", days: 365, xpPerDay: 3_000 },
  // The edge that broke integer divisors: too short to fit a 100-ladder at
  // one XP unit per level-step.
  { name: "48-hour test season", days: 2, xpPerDay: 4_500 },
];

function tune(days: number, xpPerDay: number) {
  const weeks = days / 7;
  const divisor = divisorForSeason(xpPerDay, weeks, CAP);
  return {
    ...DEFAULT_PROGRESSION_CONFIG,
    referenceXpPerDay: xpPerDay,
    targetCompletionWeeks: weeks,
    curve: { ...DEFAULT_PROGRESSION_CONFIG.curve, divisor },
  };
}

describe("a tuned season is a valid season", () => {
  for (const season of SEASONS) {
    it(`${season.name}: validates, and the cap lands at the finish line`, () => {
      const config = tune(season.days, season.xpPerDay);
      expect(validateProgressionConfigForWrite(config)).toEqual([]);

      const pacing = progressionPacing(config);
      // At or before the finish line — never past it (that fails validation)
      // and never far short of it (that is the dead zone the ladder fixes).
      expect(pacing.capSeasonFraction).toBeLessThanOrEqual(1);
      expect(pacing.capSeasonFraction).toBeGreaterThan(0.99);

      // A player who plays the whole season at the reference rate finishes it.
      const seasonXp = season.xpPerDay * season.days;
      expect(levelForXp(seasonXp, config.curve)).toBe(CAP);
    });
  }
});

describe("the content spine is identical across season shapes", () => {
  const reference = progressionPacing(tune(84, 4_500));

  for (const season of SEASONS) {
    it(`${season.name}: every gate sits at the same fraction of its season`, () => {
      const pacing = progressionPacing(tune(season.days, season.xpPerDay));
      expect(pacing.gates.map((g) => g.minLevel)).toEqual(reference.gates.map((g) => g.minLevel));

      pacing.gates.forEach((gate, i) => {
        const expected = reference.gates[i]!.seasonFraction;
        // Within 1% relative — the only slack is divisor truncation.
        expect(Math.abs(gate.seasonFraction - expected) / expected).toBeLessThan(0.01);
      });
    });
  }

  it("which means the SAME level unlocks the same content, at a different date", () => {
    const sprint = progressionPacing(tune(30, 6_000));
    const grind = progressionPacing(tune(365, 3_000));
    const tessOf = (p: typeof sprint) => p.gates.find((g) => g.contentKey === "tesseract")!;

    // Same level, same share of the season...
    expect(tessOf(sprint).minLevel).toBe(tessOf(grind).minLevel);
    expect(tessOf(sprint).seasonFraction).toBeCloseTo(tessOf(grind).seasonFraction, 2);
    // ...wildly different wall-clock dates, and different XP totals to get there.
    expect(tessOf(grind).daysIn).toBeGreaterThan(tessOf(sprint).daysIn * 5);
    expect(tessOf(grind).xpRequired).toBeGreaterThan(tessOf(sprint).xpRequired);
  });
});

describe("divisorForSeason never returns a curve that fails its own check", () => {
  it("holds across a sweep of season lengths and play rates", () => {
    for (const days of [1, 2, 7, 30, 60, 90, 180, 270, 365, 540]) {
      for (const xpPerDay of [500, 1_500, 4_500, 6_000, 20_000]) {
        const config = tune(days, xpPerDay);
        expect(validateProgressionConfigForWrite(config), `${days}d @ ${xpPerDay}/day`).toEqual([]);
        // The cap must be reachable — the whole promise of a tuned season.
        expect(xpForLevel(CAP, config.curve)).toBeLessThanOrEqual(xpPerDay * days);
      }
    }
  });
});

describe("the validator never rejects a config that is ALREADY live", () => {
  // `getProgressionConfig` re-validates on every cache miss and THROWS, so an
  // assertion added here does not just reject new configs — it runs against
  // rows already serving production. A config that stops validating is a
  // total outage, on a codebase whose CLAUDE.md records a config typo taking
  // prod down once already.
  //
  // This is the exact shape older galaxies run (the pre-100-ladder defaults,
  // seeded and never edited). Existing seasons stay on it until they end, so
  // it must keep loading without error.
  const PRE_100_LADDER = {
    curve: { divisor: 100, maxLevel: 50 },
    referenceXpPerDay: 4_500,
    targetCompletionWeeks: 12,
    weights: { exploration: 1, trade: 1, combat: 1, missions: 1, landmarks: 1, goals: 1 },
    gates: [
      { contentKind: "ship_tier", contentKey: "2", minLevel: 5 },
      { contentKind: "ship_tier", contentKey: "3", minLevel: 12 },
      { contentKind: "ship_tier", contentKey: "4", minLevel: 22 },
      { contentKind: "ship_tier", contentKey: "5", minLevel: 35 },
      { contentKind: "upgrade", contentKey: "tesseract", minLevel: 40 },
      { contentKind: "structure", contentKey: "factory", minLevel: 5 },
      { contentKind: "structure", contentKey: "shield", minLevel: 5 },
      { contentKind: "structure", contentKey: "barracks", minLevel: 12 },
      { contentKind: "structure", contentKey: "citadel", minLevel: 18 },
      { contentKind: "action", contentKey: "bounty_post", minLevel: 3 },
      { contentKind: "action", contentKey: "blackmarket_buy", minLevel: 3 },
      { contentKind: "action", contentKey: "corp_create", minLevel: 5 },
      { contentKind: "action", contentKey: "contraband_sell", minLevel: 8 },
      { contentKind: "action", contentKey: "planet_claim", minLevel: 10 },
      { contentKind: "action", contentKey: "fleet_join", minLevel: 10 },
      { contentKind: "action", contentKey: "port_siege", minLevel: 15 },
      { contentKind: "action", contentKey: "fleet_lead", minLevel: 15 },
      { contentKind: "action", contentKey: "starbase_build", minLevel: 26 },
    ],
    lossXpMultiplier: 0,
  };

  it("the live galaxies' 50-cap ladder still loads under the STRUCTURAL validator", () => {
    // This is the load-path validator — the one whose rejection is an outage.
    expect(validateProgressionConfig(PRE_100_LADDER)).toEqual([]);
  });

  it("…and it caps early, which is a tuning smell and NOT a load-time error", () => {
    // 240,100 XP to cap vs 378,000 reachable: the cap lands at ~64% of the
    // season. That is the dead zone the 100-ladder removes — a judgement for
    // the WRITE path (validateProgressionPacing), never a reason to refuse to
    // serve a config that is already live.
    const pacing = progressionPacing(PRE_100_LADDER);
    expect(pacing.capSeasonFraction).toBeLessThan(0.7);
    expect(validateProgressionConfig(PRE_100_LADDER)).toEqual([]);
    // The pacing validator has no opinion here either — the pre-100 ladder
    // fits its own 12-week window; it just tops out early.
    expect(validateProgressionPacing(PRE_100_LADDER)).toEqual([]);
  });

  it("a config the STRUCTURAL validator rejects is genuinely unusable", () => {
    // The contract that keeps the split honest: structural rejections must be
    // configs the game literally cannot run, not tuning opinions.
    const zeroDivisor = { ...PRE_100_LADDER, curve: { divisor: 0, maxLevel: 50 } };
    expect(validateProgressionConfig(zeroDivisor)).not.toEqual([]);
    const gateAboveCap = {
      ...PRE_100_LADDER,
      gates: [{ contentKind: "upgrade", contentKey: "tesseract", minLevel: 60 }],
    };
    expect(validateProgressionConfig(gateAboveCap)).not.toEqual([]);
  });

  it("an unreachable cap blocks the WRITE but never the LOAD", () => {
    // divisor 10_000 on a 12-week season: the cap needs 24M XP against 378k
    // reachable. Authoring this must fail; serving it (if it somehow got
    // stored) must not.
    const misTuned = { ...PRE_100_LADDER, curve: { divisor: 10_000, maxLevel: 50 } };
    expect(validateProgressionConfig(misTuned)).toEqual([]);
    expect(validateProgressionPacing(misTuned)).not.toEqual([]);
    expect(validateProgressionConfigForWrite(misTuned)).not.toEqual([]);
  });
});

describe("deriveCatalogGatesForCurve — catalog gates follow the season's curve", () => {
  // The 2026-08-16 review, finding 2: catalog XP gates baked for the default
  // divisor land at the wrong fraction of every OTHER season — on a 30-day
  // sprint the baked T5 requirement exceeded the sprint's entire reachable
  // XP, locking T5 hulls (and the Tesseract with them) all season.
  const sprint = {
    curve: { divisor: divisorForSeason(6_000, 30 / 7, CAP), maxLevel: CAP },
    gates: DEFAULT_PROGRESSION_CONFIG.gates,
  };

  it("re-lands every catalog gate at its intended LADDER LEVEL on any curve", () => {
    const derived = deriveCatalogGatesForCurve(DEFAULT_SHIP_CATALOG, sprint);
    for (const hull of derived.classes) {
      if (hull.epic || hull.cost <= 0) continue;
      if (hull.tier === 7) {
        // Legend gate (W3 #379): the least XP holding Legend 5 on THIS curve.
        expect(hull.xpRequired).toBe(hullTierGateXp(sprint, 7));
        expect(paragonProgress(hull.xpRequired, sprint).rank).toBe(5);
        continue;
      }
      expect(levelForXp(hull.xpRequired, sprint.curve)).toBe(
        gateFor(DEFAULT_PROGRESSION_CONFIG, "ship_tier", String(hull.tier))
      );
      expect(Number.isInteger(hull.xpRequired)).toBe(true); // fractional divisors must not leak
    }
    derived.drives.starnav.xpGates.forEach((xp, i) => {
      expect(levelForXp(xp, sprint.curve)).toBe(DEFAULT_SHIP_CATALOG.drives.starnav.ladderLevelGates![i]);
    });
    expect(levelForXp(derived.drives.warp.minXp, sprint.curve)).toBe(DEFAULT_SHIP_CATALOG.drives.warp.minLadderLevel);
  });

  it("kills the review's failure scenario: T5 hulls are reachable inside a 30-day sprint", () => {
    const derived = deriveCatalogGatesForCurve(DEFAULT_SHIP_CATALOG, sprint);
    const t5 = derived.classes.find((c) => c.tier === 5 && c.cost > 0 && !c.epic)!;
    // Undeived, the baked default (180,918 XP) exceeds the whole season
    // (180,000). Derived, it sits at the T5 gate's fraction of the ladder.
    expect(t5.xpRequired).toBeLessThan(6_000 * 30);
  });

  it("leaves a catalog WITHOUT ladder fields verbatim — legacy stored rows never move", () => {
    // The live galaxies' stored rows predate the ladder fields; their
    // absolutes are the curve they were baked for, and mid-season gates must
    // never move. Simulate that shape by stripping the fields.
    const { minLadderLevel: _w, ...legacyWarp } = DEFAULT_SHIP_CATALOG.drives.warp;
    const { ladderLevelGates: _s, ...legacyStarnav } = DEFAULT_SHIP_CATALOG.drives.starnav;
    const legacy = {
      ...DEFAULT_SHIP_CATALOG,
      drives: { ...DEFAULT_SHIP_CATALOG.drives, warp: legacyWarp, starnav: legacyStarnav },
    };
    const derived = deriveCatalogGatesForCurve(legacy, { curve: { divisor: 100, maxLevel: 50 }, gates: [] });
    expect(derived.drives.warp.minXp).toBe(legacy.drives.warp.minXp);
    expect(derived.drives.starnav.xpGates).toEqual(legacy.drives.starnav.xpGates);
    // No ship_tier gates in the config → hull gates keep their stored values
    // (derivation must never LOOSEN a catalog it cannot fully interpret).
    // T7's Legend gate is the exception: it is well-defined on any capped
    // curve, so it always lands on the curve actually being played.
    derived.classes.forEach((c, i) => {
      if (c.tier === 7 && c.cost > 0) return;
      expect(c.xpRequired).toBe(legacy.classes[i]!.xpRequired);
    });
  });
});

describe("W3 #379 — T6/T7 gates on LIVE galaxies (stored rows predate them)", () => {
  // The live pinned galaxy's stored row (prod 2026-10-06): T2–T5 at 9/23/43/70,
  // divisor 82.644, cap 100 — and no T6 gate.
  const live = {
    curve: { divisor: 82.644, maxLevel: 100 },
    gates: DEFAULT_PROGRESSION_CONFIG.gates.filter((g) => !(g.contentKind === "ship_tier" && g.contentKey === "6")),
  };

  it("an absent T6 gate falls back to the shipped L85 — never fails open at level 1", () => {
    expect(gateFor({ ...DEFAULT_PROGRESSION_CONFIG, ...live }, "ship_tier", "6")).toBe(1); // the raw lookup WOULD fail open…
    expect(hullTierGate(live, 6)).toEqual({ kind: "level", level: 85 }); // …the hull gate doesn't
    const derived = deriveCatalogGatesForCurve(DEFAULT_SHIP_CATALOG, live);
    for (const hull of derived.classes.filter((c) => c.tier === 6 && c.cost > 0)) {
      expect(levelForXp(hull.xpRequired, live.curve)).toBe(85);
      expect(levelForXp(hull.xpRequired - 1, live.curve)).toBe(84);
    }
  });

  it("existing T1–T5 gates never move on a live galaxy", () => {
    const derived = deriveCatalogGatesForCurve(DEFAULT_SHIP_CATALOG, live);
    for (const hull of derived.classes.filter((c) => c.tier <= 5 && c.cost > 0 && !c.epic)) {
      expect(levelForXp(hull.xpRequired, live.curve)).toBe(gateFor({ ...DEFAULT_PROGRESSION_CONFIG, ...live }, "ship_tier", String(hull.tier)));
    }
  });

  it("T7 = Legend 5: block reasons read Legend, the XP threshold is exact", () => {
    const xp = hullTierGateXp(live, 7)!;
    expect(hullTierBlockReason(live, xp, 7)).toBeNull();
    expect(hullTierBlockReason(live, xp - 1, 7)).toBe("Requires Legend 5 (you are Legend 4)");
    expect(hullTierBlockReason(live, 0, 7)).toContain("Requires Legend 5 — earn Legend ranks");
    expect(hullTierBlockReason(live, 0, 6)).toBe("Requires level 85 (you are level 1)");
    // A season that moves the Legend step moves the gate with it.
    expect(hullTierGateXp({ ...live, paragonXpStep: 50_000 }, 7)).toBe(Math.ceil(xpForLevel(100, live.curve) + 250_000));
  });

  it("a legacy 50-cap ladder lands T6 at the same FRACTION, strictly above its T5", () => {
    const legacy = {
      curve: { divisor: 100, maxLevel: 50 },
      gates: [
        { contentKind: "ship_tier", contentKey: "2", minLevel: 5 },
        { contentKind: "ship_tier", contentKey: "3", minLevel: 12 },
        { contentKind: "ship_tier", contentKey: "4", minLevel: 22 },
        { contentKind: "ship_tier", contentKey: "5", minLevel: 35 },
      ],
    };
    // 1 + 84 × 49/99 = 42.6 → 43
    expect(hullTierGate(legacy, 6)).toEqual({ kind: "level", level: 43 });
  });
});
