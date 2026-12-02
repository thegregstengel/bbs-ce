/**
 * #377 Legend unlocks + #378 structure levels 6–8 — the one gate table and
 * the planet ladder that reads it.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PLANET_CONFIG,
  DEFAULT_PROGRESSION_CONFIG,
  DEFAULT_STRUCTURE_LEVEL_GATES,
  INSIGNIA_REGISTRY,
  LEGEND_INSIGNIA_KEY,
  LEGEND_TITLES,
  LEGEND_TITLE_MIN_RANK,
  LEGEND_UNLOCKS,
  LEGEND_UNLOCK_KEYS,
  RANK_TITLES,
  captainIdentity,
  legendGateBlock,
  legendRankOf,
  legendUnlockFor,
  legendUnlockLadder,
  legendUnlocksEarned,
  minWholeXpForLegendRank,
  paragonProgress,
  projectStructurePayback,
  starbaseStructureLevel,
  structureCost,
  structureLevelBlock,
  structureLevelCap,
  validatePlanetConfig,
  xpForLegendRank,
  xpForLevel,
  type PlanetConfig,
  type ProgressionConfig,
} from "../index.js";

const P = DEFAULT_PROGRESSION_CONFIG;
const capXp = xpForLevel(100, P.curve);
const step = P.paragonXpStep!;
const xpAtLegend = (rank: number) => capXp + rank * step;
const xpAtLevel = (level: number) => xpForLevel(level, P.curve);

describe("Legend unlock table (#377)", () => {
  it("maps Legend milestones: 5 -> T7 hull, 10 -> structure L8, 20 -> top luxury, 40 -> title + insignia", () => {
    expect(LEGEND_UNLOCKS.map((u) => [u.key, u.minLegend])).toEqual([
      ["hull.t7", 5],
      ["structure.l8", 10],
      ["luxury.top", 20],
      ["cosmetic.legend40", 40],
    ]);
    expect(LEGEND_UNLOCKS.map((u) => u.key)).toEqual([...LEGEND_UNLOCK_KEYS]);
    expect(legendUnlockFor("cosmetic.legend40").minLegend).toBe(LEGEND_TITLE_MIN_RANK);
  });

  it("reads the rank through THE one rank function (paragonProgress)", () => {
    for (const xp of [0, capXp - 1, capXp, xpAtLegend(1) - 1, xpAtLegend(1), xpAtLegend(17) + 5]) {
      expect(legendRankOf(xp, P)).toBe(paragonProgress(xp, P).rank);
    }
    expect(xpForLegendRank(5, P)).toBe(xpAtLegend(5));
    expect(xpForLegendRank(5, { ...P, curve: { divisor: 100, maxLevel: null } })).toBeNull();
  });

  it("legendGateBlock opens exactly at the rank, with a reason below it", () => {
    const below = legendGateBlock({ xp: xpAtLegend(5) - 1 }, "hull.t7", P);
    expect(below).toMatchObject({ key: "hull.t7", minLegend: 5, legend: 4 });
    expect(below!.reason).toBe("Requires Legend 5 (you are Legend 4)");
    expect(legendGateBlock({ xp: xpAtLegend(5) }, "hull.t7", P)).toBeNull();
    // Not yet a Legend: the reason says how to become one.
    expect(legendGateBlock({ xp: 0 }, "luxury.top", P)!.reason).toContain("past level 100");
    // An uncapped curve has no Legend ranks — the gate never opens.
    expect(legendGateBlock({ xp: 10 ** 12 }, "hull.t7", { ...P, curve: { divisor: 100, maxLevel: null } })).not.toBeNull();
  });

  it("earned + ladder views agree with the gate", () => {
    expect(legendUnlocksEarned(10).map((u) => u.key)).toEqual(["hull.t7", "structure.l8"]);
    const ladder = legendUnlockLadder(xpAtLegend(10) + 10, P, step);
    expect(ladder.map((s) => s.unlocked)).toEqual([true, true, false, false]);
    expect(ladder[2]).toMatchObject({ xpRequired: xpAtLegend(20), xpToGo: xpAtLegend(20) - xpAtLegend(10) - 10 });
    expect(ladder[2]!.daysAtPace).toBeCloseTo((10 * step - 10) / step);
    expect(legendUnlockLadder(0, P, 0)[0]!.daysAtPace).toBeNull();
  });

  it("Legend 40 swaps in the exclusive title on every track; the insignia is registered", () => {
    const below = captainIdentity({ level: 100, xp: xpAtLegend(39), alignment: 0 }, { progression: P });
    expect(below.rankTitle).toBe(RANK_TITLES[RANK_TITLES.length - 1]!.neutral);
    for (const [alignment, track] of [[900, "lawful"], [0, "neutral"], [-900, "outlaw"]] as const) {
      const id = captainIdentity({ level: 100, xp: xpAtLegend(40), alignment }, { progression: P });
      expect(id.rankTitle).toBe(LEGEND_TITLES[track]);
    }
    const def = INSIGNIA_REGISTRY.find((d) => d.key === LEGEND_INSIGNIA_KEY);
    expect(def).toMatchObject({ slot: "epithet" });
    expect(def!.permanent).toBeUndefined(); // season-scoped, burns with the galaxy
  });
});

describe("structure levels 6–8 (#378)", () => {
  const C = DEFAULT_PLANET_CONFIG;

  it("ships cap 8 above the classic 5, gated L80 / L100 / Legend 10", () => {
    expect(C.structureMaxLevel).toBe(5);
    expect(structureLevelCap(C)).toBe(8);
    expect(DEFAULT_STRUCTURE_LEVEL_GATES).toEqual({
      "6": { minLevel: 80 },
      "7": { minLevel: 100 },
      "8": { minLevel: 100, legendUnlock: "structure.l8" },
    });
  });

  it("a stored row WITHOUT the block (every live galaxy) reads the default gates — no paste", () => {
    const stored: PlanetConfig = { ...C };
    delete stored.structureLevelGates;
    expect(structureLevelCap(stored)).toBe(8);
    expect(validatePlanetConfig(stored)).toEqual([]);
  });

  it("a stored `{}` turns the extension off; a hole ends the ladder", () => {
    expect(structureLevelCap({ ...C, structureLevelGates: {} })).toBe(5);
    expect(structureLevelCap({ ...C, structureLevelGates: { "6": {}, "8": { minLevel: 1 } } })).toBe(6);
  });

  it("gates at or below a higher stored classic cap are ignored, never an error (load-path safe)", () => {
    const high = { ...C, structureMaxLevel: 10 };
    expect(validatePlanetConfig(high)).toEqual([]);
    expect(structureLevelCap(high)).toBe(10);
    expect(structureLevelBlock(high, 8, { xp: 0 }, P)).toBeNull();
  });

  it("validator rejects only unusable gate rows", () => {
    expect(validatePlanetConfig({ ...C, structureLevelGates: { six: {} } as never }).join()).toMatch(/positive integer level/);
    expect(validatePlanetConfig({ ...C, structureLevelGates: { "6": { minLevel: 0 } } }).join()).toMatch(/minLevel/);
    expect(validatePlanetConfig({ ...C, structureLevelGates: { "6": { legendUnlock: "nope" as never } } }).join()).toMatch(/Legend unlock key/);
  });

  it("classic levels carry no captain gate; 6/7/8 open at L80 / L100 / Legend 10", () => {
    for (let lvl = 1; lvl <= 5; lvl++) expect(structureLevelBlock(C, lvl, { xp: 0 }, P)).toBeNull();
    expect(structureLevelBlock(C, 6, { xp: xpAtLevel(79) }, P)).toMatchObject({ code: "LEVEL_GATE" });
    expect(structureLevelBlock(C, 6, { xp: xpAtLevel(80) }, P)).toBeNull();
    expect(structureLevelBlock(C, 7, { xp: xpAtLevel(99) }, P)!.reason).toBe(
      "Structure level 7 requires captain level 100 (you are level 99)"
    );
    expect(structureLevelBlock(C, 7, { xp: capXp }, P)).toBeNull();
    expect(structureLevelBlock(C, 8, { xp: xpAtLegend(9) }, P)).toMatchObject({ code: "LEGEND_GATE" });
    expect(structureLevelBlock(C, 8, { xp: xpAtLegend(10) }, P)).toBeNull();
  });

  it("level gates clamp to a short season cap (an L50 galaxy can still reach 6 and 7)", () => {
    const short: ProgressionConfig = { ...P, curve: { divisor: 100, maxLevel: 50 } };
    expect(structureLevelBlock(C, 7, { xp: xpForLevel(50, short.curve) }, short)).toBeNull();
  });

  it("costs follow the existing per-level multipliers", () => {
    for (const [key, row] of Object.entries(C.structures)) {
      for (const lvl of [6, 7, 8]) {
        expect(structureCost(C, key, lvl)).toBe(Math.floor(row.baseCost * row.multiplier ** (lvl - 1)));
      }
    }
  });

  it("the starbase bar stays pinned at the classic 5", () => {
    expect(starbaseStructureLevel(C)).toBe(5);
    expect(starbaseStructureLevel(C)).not.toBe(structureLevelCap(C));
  });

  it("payback projects levels 6–8 and stops at the real cap", () => {
    const state = {
      structures: { warehouse: 8, habitat: 8, factory: 5, shield: 5, barracks: 5, citadel: 5 },
      population: 2_500,
      populationCap: 2_500,
      region: "middle" as const,
    };
    const values = { fuel: 20, organics: 30, equipment: 50 };
    for (const lvl of [5, 6, 7]) {
      const p = projectStructurePayback(C, { ...state, structures: { ...state.structures, factory: lvl } }, "factory", values, 6);
      expect(p).not.toBeNull();
      expect(p!.toLevel).toBe(lvl + 1);
      expect(p!.cost).toBe(structureCost(C, "factory", lvl + 1));
      expect(p!.deltaCreditsPerDay).toBeGreaterThan(0);
    }
    expect(projectStructurePayback(C, { ...state, structures: { ...state.structures, factory: 8 } }, "factory", values, 6)).toBeNull();
  });
});

// The tick's Legend 40 insignia sweep compares stored (integer) XP with this
// in SQL. A fractional bound there is not a valid bigint parameter — it
// failed staging's tick on 2026-11-11 for a season whose curve put Legend 40
// at 4302390.253.
describe("minWholeXpForLegendRank — the threshold stored XP is compared with", () => {
  // Curves a season can be created with: whole numbers, and ones that are not.
  const curves: Array<Pick<ProgressionConfig, "curve" | "paragonXpStep">> = [
    P,
    { curve: { divisor: 100, maxLevel: 100 }, paragonXpStep: 50_000 },
    { curve: { divisor: 432.5, maxLevel: 100 }, paragonXpStep: 1_589.02325 },
    { curve: { divisor: 0.1, maxLevel: 50 }, paragonXpStep: 0.3 },
    { curve: { divisor: 33.333333, maxLevel: 77 }, paragonXpStep: 12_345.678 },
    { curve: { divisor: 1 / 3, maxLevel: 100 }, paragonXpStep: 1e6 / 7 },
  ];

  it("is always a whole number, even when the exact threshold is not", () => {
    for (const cfg of curves) {
      for (const rank of [1, 5, 10, 20, LEGEND_TITLE_MIN_RANK, 99]) {
        const xp = minWholeXpForLegendRank(rank, cfg)!;
        expect(Number.isInteger(xp), `${JSON.stringify(cfg)} rank ${rank} -> ${xp}`).toBe(true);
      }
    }
    // The shape that broke the tick: exact threshold between two integers.
    const fractional = curves[2]!;
    expect(Number.isInteger(xpForLegendRank(LEGEND_TITLE_MIN_RANK, fractional)!)).toBe(false);
  });

  it("is exactly where the one rank function flips to that rank", () => {
    for (const cfg of curves) {
      for (const rank of [1, 5, 10, 20, LEGEND_TITLE_MIN_RANK, 99]) {
        const xp = minWholeXpForLegendRank(rank, cfg)!;
        expect(legendRankOf(xp, cfg), `at ${xp}`).toBeGreaterThanOrEqual(rank);
        expect(legendRankOf(xp - 1, cfg), `one below ${xp}`).toBeLessThan(rank);
      }
    }
  });

  it("matches the exact threshold when that is already whole", () => {
    expect(minWholeXpForLegendRank(5, P)).toBe(xpAtLegend(5));
    expect(minWholeXpForLegendRank(LEGEND_TITLE_MIN_RANK, P)).toBe(xpAtLegend(LEGEND_TITLE_MIN_RANK));
  });

  it("is null on an uncapped curve and 0 for rank 0", () => {
    expect(minWholeXpForLegendRank(5, { ...P, curve: { divisor: 100, maxLevel: null } })).toBeNull();
    expect(minWholeXpForLegendRank(0, P)).toBe(0);
  });
});
