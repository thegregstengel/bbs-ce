/**
 * Hull damage model — hull spec v1.0 §10 invariants (domain half).
 * Spill math, resolver hull flow, catalog hull tables, siege defeat.
 */
import { describe, it, expect } from "vitest";
import {
  applyDamageWithHullSpill,
  applyCombatLossesToRow,
  resolveCombat,
  resolveSiege,
  seededRng,
  validateShipCatalog,
  maxStatsFor,
  normalizeTech,
  repairCost,
  COMBAT_CONFIG,
  DEFAULT_CAPTURE_CONFIG,
  DEFAULT_SHIP_CATALOG,
  STARTER_SHIP,
  type CombatParticipant,
} from "../index.js";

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

// ── The spill primitive (§3.1) ────────────────────────────────────────────
describe("applyDamageWithHullSpill", () => {
  it("loss ≤ current shields ⇒ hull untouched", () => {
    const r = applyDamageWithHullSpill({ shields: 100, hull: 80 }, 100);
    expect(r).toMatchObject({ shields: 0, hull: 80, shieldLoss: 100, hullLoss: 0, destroyed: false });
  });

  it("overflow spills to hull at ×1.5, floored", () => {
    const r = applyDamageWithHullSpill({ shields: 10, hull: 80 }, 25); // overflow 15 → 22.5 → 22
    expect(r).toMatchObject({ shields: 0, hull: 58, shieldLoss: 10, hullLoss: 22, destroyed: false });
    const odd = applyDamageWithHullSpill({ shields: 0, hull: 80 }, 5); // 7.5 → 7
    expect(odd.hullLoss).toBe(7);
  });

  it("hull floors at 0 and reports destruction exactly there", () => {
    const r = applyDamageWithHullSpill({ shields: 0, hull: 30 }, 1000);
    expect(r.hull).toBe(0);
    expect(r.hullLoss).toBe(30);
    expect(r.destroyed).toBe(true);
    const survived = applyDamageWithHullSpill({ shields: 0, hull: 31 }, 20); // 30 hull loss
    expect(survived.hull).toBe(1);
    expect(survived.destroyed).toBe(false);
  });

  it("zero/negative damage is a no-op", () => {
    expect(applyDamageWithHullSpill({ shields: 5, hull: 5 }, 0)).toMatchObject({ shields: 5, hull: 5, destroyed: false });
    expect(applyDamageWithHullSpill({ shields: 5, hull: 5 }, -10).hullLoss).toBe(0);
  });

  it("uses the COMBAT_CONFIG multiplier (1.5)", () => {
    expect(COMBAT_CONFIG.HULL_SPILL_MULTIPLIER).toBe(1.5);
  });
});

// ── Resolver hull flow (§3.2) — deterministic under seeded RNG ───────────
describe("resolver hull damage", () => {
  it("healthy shields absorb the pool damage — hull untouched (typical loadout)", () => {
    for (let seed = 1; seed <= 100; seed++) {
      const a = participant({ id: "a", shields: 300, hull: 100 });
      const d = participant({ id: "d", shields: 300, hull: 100 });
      const r = resolveCombat(a, d, { allowRetreat: false, rng: seededRng(seed) });
      // damage pool 400 × eff rate ≤ ~0.7 ⇒ ≤ 280 < 300 shields — never spills.
      expect(r.effects.attrition.attacker.hull).toBe(0);
      expect(r.effects.attrition.defender.hull).toBe(0);
    }
  });

  it("a shieldless loser takes hull damage — and repeat losses reach 0 (destruction is reachable)", () => {
    let hull = 100;
    let fights = 0;
    while (hull > 0 && fights < 200) {
      const a = participant({ id: "a", fighters: 5000, torpedoes: 100 }); // overwhelming attacker
      const d = participant({ id: "d", shields: 0, hull, fighters: 0, torpedoes: 0 });
      const r = resolveCombat(a, d, { allowRetreat: false, rng: seededRng(fights + 1) });
      if (r.winner !== "attacker") continue;
      expect(r.effects.attrition.defender.hull).toBeGreaterThan(0);
      expect(r.effects.damage.defender).toBeGreaterThanOrEqual(1);
      hull -= r.effects.attrition.defender.hull;
      fights++;
      if (hull <= 0) {
        expect(r.effects.destroyed.defender).toBe(true);
      }
    }
    expect(hull).toBe(0); // no asymptote at hull 1 — max(1, …) damage floor
  });

  it("attrition equals the spill of effects.damage (winner AND loser sides)", () => {
    for (let seed = 1; seed <= 100; seed++) {
      const a = participant({ id: "a", shields: 40, hull: 120 });
      const d = participant({ id: "d", shields: 25, hull: 90 });
      const r = resolveCombat(a, d, { allowRetreat: false, rng: seededRng(seed) });
      for (const side of ["attacker", "defender"] as const) {
        const spill = applyDamageWithHullSpill(r.preCombat[side], r.effects.damage[side]);
        expect(r.effects.attrition[side].shields).toBe(spill.shieldLoss);
        expect(r.effects.attrition[side].hull).toBe(spill.hullLoss);
      }
    }
  });

  it("is deterministic: same seed + same state ⇒ same hull outcome", () => {
    const run = () =>
      resolveCombat(participant({ id: "a", shields: 10 }), participant({ id: "d", shields: 5 }), {
        allowRetreat: false,
        rng: seededRng(42),
      });
    expect(run()).toEqual(run());
  });
});

// ── Catalog hull tables (§2.1) ────────────────────────────────────────────
describe("catalog hull", () => {
  // Epic hulls ride the same role templates at T5 but sit outside the
  // 5-tier line shape this table asserts.
  const byRole = (role: string) =>
    DEFAULT_SHIP_CATALOG.classes.filter((c) => c.role === role && !c.epic).sort((a, b) => a.tier - b.tier);

  it("tier base hull × role multiplier, floored", () => {
    // T6/T7 (W3 #379) continue the ladder: tier base 750 / 1,125.
    expect(byRole("war").map((c) => c.baseStats.hull)).toEqual([125, 187, 281, 425, 625, 937, 1406]);
    expect(byRole("raider").map((c) => c.baseStats.hull)).toEqual([125, 187, 281, 425, 625, 937, 1406]);
    expect(byRole("balanced").map((c) => c.baseStats.hull)).toEqual([100, 150, 225, 340, 500, 750, 1125]);
    expect(byRole("corsair").map((c) => c.baseStats.hull)).toEqual([100, 150, 225, 340, 500, 750, 1125]);
    expect(byRole("trading").map((c) => c.baseStats.hull)).toEqual([80, 120, 180, 272, 400, 600, 900]);
    expect(byRole("smuggling").map((c) => c.baseStats.hull)).toEqual([80, 120, 180, 272, 400, 600, 900]);
  });

  it("SS Starter has 40 hull, and STARTER_SHIP agrees with the catalog", () => {
    const starter = DEFAULT_SHIP_CATALOG.classes.find((c) => c.key === "starter_scout")!;
    expect(starter.baseStats.hull).toBe(40);
    expect(STARTER_SHIP.hull).toBe(40);
    expect(STARTER_SHIP.classKey).toBe(starter.key);
  });

  it("validates: hull ladder at cap 0 gains nothing; every class hull ≥ 1", () => {
    expect(validateShipCatalog(DEFAULT_SHIP_CATALOG)).toEqual([]);
    const broken = structuredClone(DEFAULT_SHIP_CATALOG);
    broken.classes[0]!.baseStats.hull = 0;
    expect(validateShipCatalog(broken).some((e) => e.includes("hull must be >= 1"))).toBe(true);
  });

  it("maxStatsFor exposes hull (no tiers, no modules — max = base today)", () => {
    const war1 = DEFAULT_SHIP_CATALOG.classes.find((c) => c.key === "patrol_corvette")!;
    expect(maxStatsFor(war1, normalizeTech({})).hull).toBe(125);
    // shield_booster boosts shields, never hull
    const boosted = maxStatsFor(war1, normalizeTech({ modules: { shield_booster: true } }));
    expect(boosted.hull).toBe(125);
    expect(boosted.shields).toBeGreaterThan(maxStatsFor(war1, normalizeTech({})).shields);
  });

  it("repairCost charges the hull rate", () => {
    const war1 = DEFAULT_SHIP_CATALOG.classes.find((c) => c.key === "patrol_corvette")!;
    const max = maxStatsFor(war1, normalizeTech({}));
    const cost = repairCost({ shields: max.shields, hull: max.hull - 50 }, max, DEFAULT_SHIP_CATALOG.repair);
    expect(cost).toBe(Math.max(200, 50 * DEFAULT_SHIP_CATALOG.repair.perHull));
  });
});

// ── Siege defeat (§3.3) ───────────────────────────────────────────────────
describe("siege defeat losses", () => {
  it("defeat = defeatLossRate fighters + pool damage; no wipe, no disable", () => {
    const attacker = { fighters: 100, shields: 150, torps: 10, hull: 200, hasCombatAi: false };
    // rng driving a guaranteed loss: winProbability ~0 with a huge garrison.
    const r = resolveSiege(DEFAULT_CAPTURE_CONFIG, attacker, { garrison: 1_000_000, shieldBonus: 0.5, structuralDefense: 0 }, 0, seededRng(7));
    expect(r.won).toBe(false);
    expect(r.attackerLosses.fighters).toBe(Math.floor(100 * DEFAULT_CAPTURE_CONFIG.defeatLossRate));
    expect(r.attackerLosses.damage).toBe(Math.floor((150 + 200) * DEFAULT_CAPTURE_CONFIG.defeatLossRate));
    const spill = applyDamageWithHullSpill({ shields: 150, hull: 200 }, r.attackerLosses.damage);
    expect(spill.destroyed).toBe(false); // heavy, not lethal, from healthy shields (> hull/3)
    expect(spill.hull).toBeLessThan(200);
  });

  it("sieging on depleted shields risks the ship (spill can destroy)", () => {
    const r = resolveSiege(
      DEFAULT_CAPTURE_CONFIG,
      { fighters: 100, shields: 0, torps: 10, hull: 100, hasCombatAi: false },
      { garrison: 1_000_000, shieldBonus: 0.5, structuralDefense: 0 },
      0,
      seededRng(7)
    );
    expect(r.won).toBe(false);
    expect(applyDamageWithHullSpill({ shields: 0, hull: 100 }, r.attackerLosses.damage).destroyed).toBe(true);
  });

  it("victory losses are v1-parity shield damage that cannot spill", () => {
    const attacker = { fighters: 1_000_000, shields: 500, torps: 100_000, hull: 300, hasCombatAi: false };
    const r = resolveSiege(DEFAULT_CAPTURE_CONFIG, attacker, { garrison: 10, shieldBonus: 0, structuralDefense: 0 }, 1000, seededRng(3));
    expect(r.won).toBe(true);
    expect(r.attackerLosses.damage).toBeLessThanOrEqual(attacker.shields);
  });
});

// ── Equipped bonuses vs the persistent row (§3.2, conflict hunt 2026-09-22) ─
describe("applyCombatLossesToRow", () => {
  const row = { fighters: 50, shields: 30, torps: 10, hull: 100 };

  it("with nothing equipped it is exactly the spill primitive + plain attrition", () => {
    for (const damage of [0, 1, 29, 30, 31, 80, 500]) {
      const r = applyCombatLossesToRow(row, undefined, { fighters: 7, torpedoes: 3 }, damage);
      const spill = applyDamageWithHullSpill(row, damage);
      expect(r).toMatchObject({ shields: spill.shields, hull: spill.hull, hullLoss: spill.hullLoss, destroyed: spill.destroyed });
      expect(r.fighters).toBe(43);
      expect(r.torps).toBe(7);
    }
  });

  it("equipped stats absorb first and are never debited from the row", () => {
    const eq = { fighters: 5, shields: 40, torps: 2 };
    // 40 of the 60 damage lands on the item's buffer; 20 on the row's shields.
    expect(applyCombatLossesToRow(row, eq, { fighters: 4, torpedoes: 5 }, 60)).toMatchObject({
      fighters: 50,
      shields: 10,
      torps: 7,
      hull: 100,
      hullLoss: 0,
    });
    // Past both layers the overflow spills ×1.5 exactly as the resolver saw it.
    const r = applyCombatLossesToRow(row, eq, { fighters: 0, torpedoes: 0 }, 90); // 70 shields, 20 over → 30 hull
    expect(r).toMatchObject({ shields: 0, hull: 70, hullLoss: 30, destroyed: false });
  });

  it("an equipped shield item never makes the row worse than fighting without it (same seed, same winner)", () => {
    let compared = 0;
    for (let seed = 1; seed <= 300; seed++) {
      for (const rowShields of [0, 20, 150]) {
        const base = { shields: rowShields, hull: 100, fighters: 40, torpedoes: 5 };
        const bare = resolveCombat(participant({ id: "a", ...base }), participant({ id: "d" }), {
          allowRetreat: false,
          rng: seededRng(seed),
        });
        const withItem = resolveCombat(participant({ id: "a", ...base, shields: rowShields + 40 }), participant({ id: "d" }), {
          allowRetreat: false,
          rng: seededRng(seed),
        });
        if (bare.winner !== withItem.winner) continue;
        compared++;
        const rowState = { fighters: 40, shields: rowShields, torps: 5, hull: 100 };
        const noItem = applyCombatLossesToRow(rowState, undefined, bare.effects.attrition.attacker, bare.effects.damage.attacker);
        const item = applyCombatLossesToRow(
          rowState,
          { fighters: 0, shields: 40, torps: 0 },
          withItem.effects.attrition.attacker,
          withItem.effects.damage.attacker
        );
        expect(item.hullLoss).toBeLessThanOrEqual(noItem.hullLoss);
        expect(item.shields).toBeGreaterThanOrEqual(noItem.shields);
        // The row view agrees with the resolver's participant view on destruction.
        expect(item.destroyed).toBe(withItem.effects.destroyed.attacker);
      }
    }
    expect(compared).toBeGreaterThan(500);
  });
});
