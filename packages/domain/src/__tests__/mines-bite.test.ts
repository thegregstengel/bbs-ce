/**
 * #370 mines bite (stack-scaled trigger cap + new-player survival floor) and
 * #371 Patrol-line sweeping — the pure rules.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_ORDNANCE_CATALOG,
  applyMineDamage,
  canSweepMines,
  mineTriggerCapFor,
  rollMineTriggers,
  sweepableMines,
  validateOrdnanceCatalog,
  type OrdnanceCatalog,
} from "../ordnance.js";
import { STARTER_SHIP } from "../identity.js";

const LEGACY: OrdnanceCatalog = (() => {
  // A stored pre-#370 row: none of the new knobs.
  const { mineTriggerScaling: _a, mineSurvivalFloorMaxTier: _b, mineSweep: _c, ...rest } = DEFAULT_ORDNANCE_CATALOG;
  return rest;
})();

describe("mineTriggerCapFor (#370)", () => {
  it("a legacy row with no scaling block keeps the flat cap", () => {
    expect(mineTriggerCapFor(LEGACY, 5)).toBe(3);
    expect(mineTriggerCapFor(LEGACY, 100)).toBe(3);
    expect(mineTriggerCapFor(LEGACY, 150)).toBe(3);
  });

  it("scales ceil(stack/10), never below the legacy cap, never past 10", () => {
    const c = DEFAULT_ORDNANCE_CATALOG;
    expect(mineTriggerCapFor(c, 1)).toBe(3);
    expect(mineTriggerCapFor(c, 30)).toBe(3);
    expect(mineTriggerCapFor(c, 31)).toBe(4);
    expect(mineTriggerCapFor(c, 55)).toBe(6);
    expect(mineTriggerCapFor(c, 100)).toBe(10); // a full sector bites at the ceiling
    expect(mineTriggerCapFor(c, 150)).toBe(10);
  });

  it("rollMineTriggers honours the scaled cap", () => {
    const always = () => 0; // every per-mine roll fires
    expect(rollMineTriggers({ count: 100, attack: 8 }, DEFAULT_ORDNANCE_CATALOG, always).triggered).toBe(10);
    expect(rollMineTriggers({ count: 100, attack: 8 }, LEGACY, always).triggered).toBe(3);
    expect(rollMineTriggers({ count: 2, attack: 8 }, DEFAULT_ORDNANCE_CATALOG, always).triggered).toBe(2);
  });

  it("validates the knobs, and a legacy row still validates", () => {
    expect(validateOrdnanceCatalog(DEFAULT_ORDNANCE_CATALOG)).toEqual([]);
    expect(validateOrdnanceCatalog(LEGACY)).toEqual([]);
    expect(validateOrdnanceCatalog({ ...LEGACY, mineTriggerScaling: { minesPerTrigger: 0, maxTriggers: 10 } })).not.toEqual([]);
    // maxTriggers below the legacy floor would make the clamp nonsense.
    expect(validateOrdnanceCatalog({ ...LEGACY, mineTriggerScaling: { minesPerTrigger: 10, maxTriggers: 2 } })).not.toEqual([]);
    expect(validateOrdnanceCatalog({ ...LEGACY, mineSurvivalFloorMaxTier: 6 })).not.toEqual([]);
    expect(validateOrdnanceCatalog({ ...LEGACY, mineSweep: { minTier: 0, torpsPerMine: 1 } })).not.toEqual([]);
    expect(validateOrdnanceCatalog({ ...LEGACY, mineSweep: { minTier: 3, torpsPerMine: 0 } })).not.toEqual([]);
  });
});

describe("applyMineDamage — the new-player survival floor (#370)", () => {
  const starter = { shields: STARTER_SHIP.shields, hull: STARTER_SHIP.hull };

  it("a fresh starter scout survives a full-sector entry at 1 hull", () => {
    const hit = applyMineDamage(starter, 480, 1, DEFAULT_ORDNANCE_CATALOG);
    expect(hit).toMatchObject({ destroyed: false, floored: true, shields: 0, hull: 1, hullLoss: STARTER_SHIP.hull - 1 });
  });

  it("the floor buys ONE escape: a ship already at 1 hull dies on the next entry", () => {
    const hit = applyMineDamage({ shields: 0, hull: 1 }, 40, 1, DEFAULT_ORDNANCE_CATALOG);
    expect(hit.destroyed).toBe(true);
    expect(hit.floored).toBe(false);
  });

  it("T2+ hulls get no floor; a non-lethal hit is untouched", () => {
    expect(applyMineDamage({ shields: 225, hull: 150 }, 480, 2, DEFAULT_ORDNANCE_CATALOG).destroyed).toBe(true);
    expect(applyMineDamage(starter, 10, 1, DEFAULT_ORDNANCE_CATALOG)).toMatchObject({ floored: false, shields: 5, hull: 40 });
  });

  it("unknown tier gets no floor; floor tier 0 disables; absent knob defaults to T1", () => {
    expect(applyMineDamage(starter, 480, null, DEFAULT_ORDNANCE_CATALOG).destroyed).toBe(true);
    expect(applyMineDamage(starter, 480, 1, { ...DEFAULT_ORDNANCE_CATALOG, mineSurvivalFloorMaxTier: 0 }).destroyed).toBe(true);
    expect(applyMineDamage(starter, 480, 1, LEGACY).floored).toBe(true);
  });
});

describe("Patrol-line sweeping (#371)", () => {
  const c = DEFAULT_ORDNANCE_CATALOG;
  it("Federation patrol hulls at T3+ sweep; other lines and lower tiers do not", () => {
    expect(canSweepMines({ faction: "Federation", role: "patrol", tier: 3 }, c)).toBe(true);
    expect(canSweepMines({ faction: "Federation", role: "patrol", tier: 5 }, c)).toBe(true);
    expect(canSweepMines({ faction: "Federation", role: "patrol", tier: 2 }, c)).toBe(false);
    expect(canSweepMines({ faction: "Federation", role: "enforcer", tier: 4 }, c)).toBe(false);
    expect(canSweepMines({ faction: "Pirate", role: "patrol", tier: 4 }, c)).toBe(false);
    expect(canSweepMines(null, c)).toBe(false);
  });

  it("clears min(field, torps/torpsPerMine, ask)", () => {
    expect(sweepableMines({ hostileMines: 40, torps: 100 }, c)).toBe(40);
    expect(sweepableMines({ hostileMines: 40, torps: 12 }, c)).toBe(12);
    expect(sweepableMines({ hostileMines: 40, torps: 100, requested: 5 }, c)).toBe(5);
    expect(sweepableMines({ hostileMines: 40, torps: 9 }, { ...c, mineSweep: { minTier: 3, torpsPerMine: 2 } })).toBe(4);
    expect(sweepableMines({ hostileMines: 0, torps: 100 }, c)).toBe(0);
  });
});
