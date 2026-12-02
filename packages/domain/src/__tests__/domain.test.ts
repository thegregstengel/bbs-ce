/**
 * Invariant suite for the pure domain core. These are the properties that
 * must survive every future rebalance — numbers may move, invariants may not.
 */
import { describe, it, expect } from "vitest";
import {
  getCycleBoundary,
  isInPreviousCycle,
  calculateTurnState,
  DEFAULT_MAX_TURNS,
  levelForXp,
  xpForLevel,
  meetsLevelGate,
  buyPrice,
  sellPrice,
  stockDeviation,
  driftRestock,
  pressureMultiplier,
  DEFAULT_MARKET_TUNING,
  resolveCombat,
  calculateRetreatChance,
  resolveHazardFlags,
  factionCombatBonus,
  cloakExpiry,
  validateItemsCatalog,
  DEFAULT_ITEMS_CATALOG,
  DEFAULT_SHIP_CLOAK_HOURS,
  COMBAT_CONFIG,
  type CombatParticipant,
  type Rng,
} from "../index.js";

/** Deterministic LCG rng for replayable combat (warmed up — consecutive
 * integer seeds produce correlated first outputs otherwise). */
function seededRng(seed: number): Rng {
  let s = seed >>> 0;
  const next = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
  next();
  next();
  next();
  return next;
}

function participant(overrides: Partial<CombatParticipant> = {}): CombatParticipant {
  return {
    id: "p1",
    alignment: "neutral",
    xpTier: 2,
    region: "middle",
    fighters: 50,
    shields: 100,
    torpedoes: 10,
    hull: 100,
    role: {
      offense: 1.0,
      defense: 1.0,
      escapeRating: 0.4,
      basePower: 200,
      lootFactor: { credits: 0.25, cargo: 0.3 },
      creditCap: 20000,
    },
    isPlayer: true,
    credits: 10000,
    cargo: { fuel: 40, organics: 30, equipment: 10 },
    ...overrides,
  };
}

// ── Turns ────────────────────────────────────────────────────────────────
describe("turn cycles", () => {
  const at = (h: number, m = 0) => new Date(Date.UTC(2026, 6, 8, h, m));

  it("boundaries land on 0/4/8/12/16/20 UTC", () => {
    for (const h of [0, 3, 4, 7, 11, 15, 19, 23]) {
      const b = getCycleBoundary(at(h, 30));
      expect(b.currentBoundary.getUTCHours() % 4).toBe(0);
      expect(b.nextBoundary.getTime() - b.currentBoundary.getTime()).toBe(4 * 3600_000);
    }
  });

  it("resets exactly when last reset was in a prior cycle (no carryover)", () => {
    const now = at(9); // cycle 08:00–12:00
    expect(isInPreviousCycle(at(7, 59), now)).toBe(true);
    expect(isInPreviousCycle(at(8, 0), now)).toBe(false);
    const reset = calculateTurnState(at(7), 3, DEFAULT_MAX_TURNS, now);
    expect(reset.shouldReset).toBe(true);
    expect(reset.remaining).toBe(DEFAULT_MAX_TURNS); // full reset, unused turns discarded
    const noReset = calculateTurnState(at(8, 30), 3, DEFAULT_MAX_TURNS, now);
    expect(noReset.remaining).toBe(3);
  });

  it("null last-reset always resets", () => {
    expect(calculateTurnState(null, 0, 250, at(1)).shouldReset).toBe(true);
  });
});

// ── Progression ──────────────────────────────────────────────────────────
describe("xp curve", () => {
  it("is monotonic and anchored at level 1", () => {
    expect(levelForXp(0)).toBe(1);
    let prev = 1;
    for (let xp = 0; xp <= 300_000; xp += 1000) {
      const l = levelForXp(xp);
      expect(l).toBeGreaterThanOrEqual(prev);
      prev = l;
    }
  });

  it("xpForLevel inverts levelForXp at the boundary", () => {
    for (const level of [2, 5, 10, 25, 50]) {
      const xp = xpForLevel(level);
      expect(levelForXp(xp)).toBe(level);
      expect(levelForXp(xp - 1)).toBe(level - 1);
    }
  });

  it("respects maxLevel and gates content", () => {
    expect(levelForXp(1e9, { divisor: 100, maxLevel: 50 })).toBe(50);
    expect(meetsLevelGate(xpForLevel(10), 10)).toBe(true);
    expect(meetsLevelGate(xpForLevel(10) - 1, 10)).toBe(false);
  });
});

// ── Ship cloak ───────────────────────────────────────────────────────────
describe("ship cloak duration", () => {
  it("runs a FIXED window from activation, config-driven, never a world boundary", () => {
    const now = new Date("2026-08-04T03:59:00.000Z"); // one minute before a 4h boundary
    expect(cloakExpiry(now, DEFAULT_ITEMS_CATALOG).toISOString()).toBe("2026-08-04T05:59:00.000Z");
    expect(DEFAULT_ITEMS_CATALOG.shipCloakHours).toBe(DEFAULT_SHIP_CLOAK_HOURS);
    // Catalogs stored before the knob existed keep the default.
    expect(cloakExpiry(now, {}).getTime()).toBe(now.getTime() + DEFAULT_SHIP_CLOAK_HOURS * 3600_000);
    // Seasons retune it.
    expect(cloakExpiry(now, { shipCloakHours: 6 }).toISOString()).toBe("2026-08-04T09:59:00.000Z");
    expect(validateItemsCatalog({ items: [], shipCloakHours: 0 })).toContain("items: shipCloakHours must be > 0");
  });
});

// ── Hybrid market ────────────────────────────────────────────────────────
describe("hybrid market", () => {
  const t = DEFAULT_MARKET_TUNING;

  it("prices stay inside anchor ± swingMax (no pressure)", () => {
    const anchor = 100;
    for (let stock = 0; stock <= 2000; stock += 50) {
      const p = buyPrice(anchor, stock, 1000, 2000, 0, t);
      expect(p).toBeGreaterThanOrEqual(Math.floor(anchor * (1 - t.swingMax)));
      expect(p).toBeLessThanOrEqual(Math.ceil(anchor * (1 + t.swingMax)));
    }
  });

  it("scarcity raises buy price; abundance lowers it; baseline = anchor", () => {
    expect(buyPrice(100, 1000, 1000, 2000)).toBe(100);
    expect(buyPrice(100, 100, 1000, 2000)).toBeGreaterThan(100); // scarce
    expect(buyPrice(100, 1900, 1000, 2000)).toBeLessThan(100); // flooded
    expect(stockDeviation(0, 1000, 2000)).toBe(1);
    expect(stockDeviation(2000, 1000, 2000)).toBe(-1);
  });

  it("sell price is always below buy price at equal state (the spread)", () => {
    for (let stock = 0; stock <= 2000; stock += 100) {
      expect(sellPrice(100, stock, 1000, 2000)).toBeLessThan(buyPrice(100, stock, 1000, 2000));
    }
  });

  it("pressure is capped and never negative", () => {
    expect(pressureMultiplier(0)).toBe(1);
    expect(pressureMultiplier(1e12)).toBe(t.pressureCap);
    expect(pressureMultiplier(-500)).toBe(1);
  });

  it("drift restock converges to baseline from both sides without overshoot", () => {
    let low = 0;
    let high = 2000;
    for (let i = 0; i < 200; i++) {
      low = driftRestock(low, 1000, 0.1);
      high = driftRestock(high, 1000, 0.1);
    }
    expect(low).toBe(1000);
    expect(high).toBe(1000);
  });
});

// ── Combat ───────────────────────────────────────────────────────────────
describe("combat resolver", () => {
  it("is deterministic under a seeded rng (replayable)", () => {
    const a = participant({ id: "a" });
    const d = participant({ id: "d" });
    const r1 = resolveCombat(a, d, { rng: seededRng(42) });
    const r2 = resolveCombat(a, d, { rng: seededRng(42) });
    expect(r1).toEqual(r2);
  });

  it("win probability is always clamped to [0.05, 0.95]", () => {
    const godship = participant({ fighters: 100000, torpedoes: 5000, shields: 5000, xpTier: 5 });
    const dinghy = participant({ fighters: 0, torpedoes: 0, shields: 0, xpTier: 1, isPlayer: false });
    const r = resolveCombat(godship, dinghy, { allowRetreat: false, rng: seededRng(1) });
    expect(r.calculations.winProbability).toBeLessThanOrEqual(COMBAT_CONFIG.WIN_PROB_MAX);
    const r2 = resolveCombat(dinghy, godship, { allowRetreat: false, rng: seededRng(1) });
    expect(r2.calculations.winProbability).toBeGreaterThanOrEqual(COMBAT_CONFIG.WIN_PROB_MIN);
  });

  it("attrition never exceeds holdings and is never negative", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const a = participant({ id: "a" });
      const d = participant({ id: "d" });
      const r = resolveCombat(a, d, { allowRetreat: false, rng: seededRng(seed) });
      for (const side of ["attacker", "defender"] as const) {
        const pre = r.preCombat[side];
        const loss = r.effects.attrition[side];
        expect(loss.fighters).toBeGreaterThanOrEqual(0);
        expect(loss.shields).toBeGreaterThanOrEqual(0);
        expect(loss.torpedoes).toBeGreaterThanOrEqual(0);
        expect(loss.hull).toBeGreaterThanOrEqual(0);
        expect(loss.fighters).toBeLessThanOrEqual(pre.fighters);
        expect(loss.shields).toBeLessThanOrEqual(pre.shields);
        expect(loss.torpedoes).toBeLessThanOrEqual(pre.torpedoes);
        expect(loss.hull).toBeLessThanOrEqual(pre.hull);
      }
    }
  });

  it("loot never exceeds the loser's assets (conservation)", () => {
    for (let seed = 1; seed <= 100; seed++) {
      const a = participant({ id: "a" });
      const d = participant({ id: "d", credits: 500, cargo: { fuel: 5, organics: 0, equipment: 2 } });
      const r = resolveCombat(a, d, { allowRetreat: false, rng: seededRng(seed) });
      if (r.winner === "attacker") {
        expect(r.effects.loot.credits).toBeLessThanOrEqual(500);
        expect(r.effects.loot.cargo["fuel"] ?? 0).toBeLessThanOrEqual(5);
        expect(r.effects.loot.cargo["equipment"] ?? 0).toBeLessThanOrEqual(2);
      }
    }
  });

  it("escape costs nothing; a fight always damages the loser (hull spec §3.2)", () => {
    const a = participant({ id: "a" });
    const d = participant({ id: "d", role: { ...participant().role, escapeRating: 1 } });
    let sawEscape = false;
    let sawFight = false;
    for (let seed = 1; seed <= 100; seed++) {
      const r = resolveCombat(a, d, { rng: seededRng(seed) });
      if (r.winner === "escape") {
        sawEscape = true;
        expect(r.effects.damage.attacker).toBe(0);
        expect(r.effects.damage.defender).toBe(0);
        expect(r.effects.destroyed.attacker).toBe(false);
        expect(r.effects.destroyed.defender).toBe(false);
      } else {
        sawFight = true;
        const loserSide = r.winner === "attacker" ? "defender" : "attacker";
        expect(r.effects.damage[loserSide]).toBeGreaterThanOrEqual(1);
      }
    }
    expect(sawEscape && sawFight).toBe(true);
  });

  it("escape chance is clamped and only players can retreat", () => {
    const a = participant({ id: "a", fighters: 100000 });
    const d = participant({ id: "d", role: { ...participant().role, escapeRating: 0 } });
    const hz = resolveHazardFlags([]);
    const chance = calculateRetreatChance(a, d, "middle", hz);
    expect(chance).toBeGreaterThanOrEqual(COMBAT_CONFIG.MIN_ESCAPE_CHANCE);
    expect(chance).toBeLessThanOrEqual(COMBAT_CONFIG.MAX_ESCAPE_CHANCE);
    const npc = participant({ isPlayer: false });
    const r = resolveCombat(a, npc, { rng: seededRng(3) });
    expect(r.calculations.retreatAttempted).toBe(false);
  });

  it("faction combat bonus rides THE benefit curve — 2/3/4/5% at 500/600/750/900, cap 5% (#1065 / factions §4)", () => {
    expect(factionCombatBonus(0)).toBe(0);
    expect(factionCombatBonus(250)).toBe(0); // below membership — no factional reward
    expect(factionCombatBonus(499)).toBe(0);
    expect(factionCombatBonus(500)).toBeCloseTo(0.02);
    expect(factionCombatBonus(600)).toBeCloseTo(0.03);
    expect(factionCombatBonus(750)).toBeCloseTo(0.04);
    expect(factionCombatBonus(900)).toBeCloseTo(0.05);
    expect(factionCombatBonus(1000)).toBe(0.05);
    expect(factionCombatBonus(-1000)).toBe(0.05);
  });

  it("patrol NPCs drop nothing (v1 rule preserved)", () => {
    const a = participant({ id: "a", fighters: 5000 });
    const patrol = participant({ id: "n", isPlayer: false, alignment: "federation" });
    for (let seed = 1; seed <= 50; seed++) {
      const r = resolveCombat(a, patrol, { allowRetreat: false, rng: seededRng(seed) });
      if (r.winner === "attacker") {
        expect(r.effects.loot.credits).toBe(0);
        return;
      }
    }
    throw new Error("attacker never won in 50 seeds — implausible");
  });

  it("PvP immunity constant is 2 minutes (C2: the write path must use THIS)", () => {
    expect(COMBAT_CONFIG.PVP_IMMUNITY_DURATION_MS).toBe(120_000);
  });
});
