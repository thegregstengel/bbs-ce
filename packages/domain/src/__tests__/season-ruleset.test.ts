/**
 * W4 next-season ruleset (#384 #385 #387 #388): every rule keys off a field
 * pinned at season creation; a row WITHOUT the fields (the live season)
 * must behave exactly as before.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_CHAT_CONFIG,
  DEFAULT_EPIC_GOALS,
  DEFAULT_MERCENARIES_CONFIG,
  DEFAULT_PROGRESSION_CONFIG,
  DEFAULT_TECHHUB_CATALOG,
  LADDER_CAP_TARGET_FRACTION,
  MAX_EFFECTIVE_TURNS_PER_DAY,
  NEXT_SEASON_GATES,
  chatWithSeasonGate,
  describeGate,
  epicGoalStatus,
  epicScalingFactors,
  epicScalingForSeason,
  layMinesLevelGate,
  measurePace,
  mercenariesWithSeasonGates,
  milestoneLadder,
  nextSeasonGates,
  planSeasonLadder,
  techhubWithSeasonGates,
  tradeLegXpBase,
  hasCostBasis,
  validateProgressionConfig,
  validateProgressionConfigForWrite,
  xpForLevel,
  type EpicEvalContext,
  type ProgressionConfig,
} from "../index.js";

/** The live galaxy's stored row shape (AstraPrime, pinned 2026-08-18): no W4 fields. */
const LIVE_ROW: ProgressionConfig = {
  ...DEFAULT_PROGRESSION_CONFIG,
  curve: { divisor: 82.644, maxLevel: 100 },
  gates: DEFAULT_PROGRESSION_CONFIG.gates.filter((g) => !(g.contentKind === "ship_tier" && g.contentKey === "6")),
  seasonPinned: true,
  targetCompletionWeeks: 180 / 7,
};

const NEXT: ProgressionConfig = {
  ...LIVE_ROW,
  gates: nextSeasonGates(),
  tradeXpMode: "profit",
  epicScaling: epicScalingForSeason(180),
};

describe("#384 trade XP", () => {
  it("a row without tradeXpMode pays the legacy volume rule on both legs, bit for bit", () => {
    for (const subtotal of [0, 499, 500, 12_345, 1_000_000]) {
      expect(tradeLegXpBase(LIVE_ROW, { side: "buy", subtotal })).toBe(Math.floor(subtotal / 500));
      expect(tradeLegXpBase(LIVE_ROW, { side: "sell", subtotal, profit: 99_999 })).toBe(Math.floor(subtotal / 500));
    }
  });

  it("profit mode pays realised profit ÷ 250 on the sell leg only", () => {
    expect(tradeLegXpBase(NEXT, { side: "buy", subtotal: 1_000_000 })).toBe(0);
    expect(tradeLegXpBase(NEXT, { side: "sell", subtotal: 50_000, profit: 2_600 })).toBe(10);
    expect(tradeLegXpBase(NEXT, { side: "sell", subtotal: 50_000, profit: -400 })).toBe(0); // a loss earns nothing
    expect(tradeLegXpBase(NEXT, { side: "sell", subtotal: 50_000 })).toBe(0);
  });

  it("#491 mid-season switch: a lot with no recorded cost basis earns no profit XP (not XP on the whole sale)", () => {
    expect(hasCostBasis(0)).toBe(false);
    expect(hasCostBasis(1)).toBe(true);
    // avgCost 0 → profit === the whole proceeds; profit mode must NOT pay on it.
    expect(tradeLegXpBase(NEXT, { side: "sell", subtotal: 150_000, profit: 145_500, costBasisKnown: false })).toBe(0);
    expect(tradeLegXpBase(NEXT, { side: "sell", subtotal: 150_000, profit: 2_500, costBasisKnown: true })).toBe(10);
    // The volume rule ignores the flag — the live season is bit-identical until the paste.
    expect(tradeLegXpBase(LIVE_ROW, { side: "sell", subtotal: 150_000, profit: 145_500, costBasisKnown: false })).toBe(300);
  });

  it("validates the mode when present and accepts rows without it", () => {
    expect(validateProgressionConfig(LIVE_ROW)).toEqual([]);
    expect(validateProgressionConfig({ ...LIVE_ROW, tradeXpMode: "bogus" as never })).toContain(
      'progression: tradeXpMode must be "volume" or "profit"'
    );
  });
});

describe("#385 straggler gates", () => {
  it("pins the decided remap: tech hub L9–35, mercs L9/23/43, minelaying L19, chat L3", () => {
    const tech = NEXT_SEASON_GATES.filter((g) => g.contentKind === "tech_module").map((g) => g.minLevel);
    expect(Math.min(...tech)).toBe(9);
    expect(Math.max(...tech)).toBe(35);
    expect(tech).toHaveLength(DEFAULT_TECHHUB_CATALOG.modules.length);
    const mercs = mercenariesWithSeasonGates(DEFAULT_MERCENARIES_CONFIG, NEXT).tiers.map((t) => t.minLevel);
    expect(mercs).toEqual([9, 23, 43]);
    expect(layMinesLevelGate(8, NEXT)).toBe(19);
    expect(chatWithSeasonGate(DEFAULT_CHAT_CONFIG, NEXT).minLevelToPost).toBe(3);
  });

  it("keeps the tech modules' relative order", () => {
    const old = new Map(DEFAULT_TECHHUB_CATALOG.modules.map((m) => [m.key, m.minLevel]));
    const remapped = techhubWithSeasonGates(DEFAULT_TECHHUB_CATALOG, NEXT).modules;
    for (const a of remapped) {
      for (const b of remapped) {
        if (old.get(a.key)! < old.get(b.key)!) expect(a.minLevel).toBeLessThan(b.minLevel);
      }
    }
  });

  it("an unpinned row reads every module's own level (the live galaxy is unchanged)", () => {
    expect(techhubWithSeasonGates(DEFAULT_TECHHUB_CATALOG, LIVE_ROW)).toEqual(DEFAULT_TECHHUB_CATALOG);
    expect(mercenariesWithSeasonGates(DEFAULT_MERCENARIES_CONFIG, LIVE_ROW)).toEqual(DEFAULT_MERCENARIES_CONFIG);
    expect(layMinesLevelGate(8, LIVE_ROW)).toBe(8);
    expect(chatWithSeasonGate(DEFAULT_CHAT_CONFIG, LIVE_ROW)).toEqual(DEFAULT_CHAT_CONFIG);
  });

  it("the pinned table still validates, and every new gate has Captain's Log copy", () => {
    expect(validateProgressionConfig(NEXT)).toEqual([]);
    for (const g of NEXT_SEASON_GATES) expect(describeGate(g).detail).not.toMatch(/^Unlocks /);
    const labels = milestoneLadder(NEXT.gates, "neutral").filter((r) => r.key.startsWith("tech_module:"));
    expect(labels.map((l) => l.label)).toContain("Cargo Compressors");
  });
});

describe("#387 epic scaling", () => {
  const ctx = (over: Partial<EpicEvalContext> = {}): EpicEvalContext => ({ stats: {}, standing: {}, sectorCount: 500, ...over });
  const fed = DEFAULT_EPIC_GOALS.find((g) => g.id === "epic-federation-service")!;
  const merchant = DEFAULT_EPIC_GOALS.find((g) => g.id === "epic-merchant-empire")!;

  it("no pin = thresholds as written", () => {
    expect(epicScalingFactors(undefined, 19)).toBeUndefined();
    const status = epicGoalStatus(fed, ctx({ stats: { federationClaimsRedeemed: 49 }, standing: { federation: 9_999 } }));
    expect(status.requirements[0]).toMatchObject({ target: 50, label: "Redeem 50 Federation bounty claims", met: false });
  });

  it("a 180-day season scales non-PvP counts ×6; standing floors never scale", () => {
    const scaling = epicScalingFactors(epicScalingForSeason(180), 100)!;
    const s = epicGoalStatus(merchant, ctx({ scaling, stats: { tradesCompleted: 4_000 }, standing: { guild: 3_000 } }));
    expect(s.requirements[0]).toMatchObject({ target: 24_000, label: "Complete 24,000 trade legs", met: false });
    expect(s.requirements[1]).toMatchObject({ target: 3_000, met: true });
  });

  it("PvP counts scale by live population only (19 active of 100 → ×0.19), floored", () => {
    const scaling = epicScalingFactors(epicScalingForSeason(180), 19)!;
    const s = epicGoalStatus(fed, ctx({ scaling, stats: { federationClaimsRedeemed: 10 }, standing: { federation: 2_500 } }));
    expect(s.requirements[0]).toMatchObject({ target: 10, label: "Redeem 10 Federation bounty claims", met: true });
    expect(s.completed).toBe(true);
    expect(epicScalingFactors(epicScalingForSeason(180), 2)!.populationFactor).toBe(0.1);
    expect(epicScalingFactors(epicScalingForSeason(180), 500)!.populationFactor).toBe(1);
  });
});

describe("#388 ladder from measured pace", () => {
  const pace = { sourceGalaxyId: "astraprime-1", measuredPlayers: 12, medianXpPerTurn: 6, medianTurnsPerDay: 700 };

  it("lands the cap at 80% of the season for the median captain", () => {
    const plan = planSeasonLadder({ pace, durationDays: 180 });
    expect(plan.ladder.source).toBe("measured");
    expect(plan.referenceXpPerDay).toBe(4_200);
    expect(plan.projectedCapDay).toBeLessThanOrEqual(180 * LADDER_CAP_TARGET_FRACTION);
    expect(plan.projectedCapDay).toBeGreaterThan(180 * LADDER_CAP_TARGET_FRACTION - 0.1);
    const config = { ...NEXT, curve: { divisor: plan.divisor, maxLevel: 100 }, referenceXpPerDay: plan.referenceXpPerDay, targetCompletionWeeks: plan.targetCompletionWeeks };
    expect(validateProgressionConfigForWrite(config)).toEqual([]);
  });

  it("caps measured turns/day at the banked-turn budget", () => {
    const plan = planSeasonLadder({ pace: { ...pace, medianTurnsPerDay: 2_400 }, durationDays: 180 });
    expect(plan.ladder.turnsPerDay).toBe(MAX_EFFECTIVE_TURNS_PER_DAY);
    expect(plan.referenceXpPerDay).toBe(6_000);
  });

  it("falls back to the shipped 4,500/day with no or too little data", () => {
    for (const p of [null, { ...pace, measuredPlayers: 2 }, { ...pace, medianXpPerTurn: null }]) {
      const plan = planSeasonLadder({ pace: p, durationDays: 180 });
      expect(plan.ladder.source).toBe("fallback");
      expect(plan.referenceXpPerDay).toBe(DEFAULT_PROGRESSION_CONFIG.referenceXpPerDay);
    }
  });

  it("an operator override wins and the projection follows it", () => {
    const plan = planSeasonLadder({ pace, durationDays: 180, divisorOverride: 50 });
    expect(plan.ladder.source).toBe("override");
    expect(plan.divisor).toBe(50);
    expect(plan.projectedCapDay).toBeCloseTo(xpForLevel(100, { divisor: 50, maxLevel: 100 }) / 4_200, 1);
  });

  it("measurePace takes medians over captains who spent turns", () => {
    const m = measurePace("g", [
      { xp: 6_000, actions: 1_000, days: 10 },
      { xp: 1_000, actions: 500, days: 10 },
      { xp: 9_000, actions: 1_000, days: 5 },
      { xp: 500, actions: 0, days: 10 }, // idle seat: no XP/turn to measure
    ]);
    expect(m.measuredPlayers).toBe(3);
    expect(m.medianXpPerTurn).toBe(6);
    expect(m.medianTurnsPerDay).toBe(100);
    expect(m.tradeXpShare).toBe(0); // no trade XP in the samples
    expect(measurePace("g", [{ xp: 100, tradeXp: 25, actions: 10, days: 1 }]).tradeXpShare).toBe(0.25);
  });
});
