/**
 * Ordnance power/odds primitives (conflict spec §4). These exist so the
 * pre-attack PREVIEW and the attack itself weigh the same field with the same
 * maths — a second copy is exactly how a preview starts lying about the odds.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_ORDNANCE_CATALOG,
  decayOrdnanceStep,
  ordnanceAttackBaseWinChance,
  ordnanceAttackWinChance,
  ordnanceDecayDaysToEmpty,
  ordnancePower,
  projectOrdnanceDecay,
  shipOrdnancePower,
  deployHeadroom,
  effectiveSectorCap,
  validateOrdnanceCatalog,
} from "../ordnance.js";

describe("ordnance catalog price field (open item #10)", () => {
  it("carries no price (the items catalog is the authority) and still validates stored rows that do", () => {
    for (const row of DEFAULT_ORDNANCE_CATALOG.types) expect(row).not.toHaveProperty("cost");
    const stored = { ...DEFAULT_ORDNANCE_CATALOG, types: DEFAULT_ORDNANCE_CATALOG.types.map((t) => ({ ...t, cost: 250 })) };
    expect(validateOrdnanceCatalog(stored)).toEqual([]);
  });
});

describe("ordnancePower", () => {
  it("weighs each stack as count × (attack + defense)", () => {
    // turrets: attack 12 + defense 2 = 14; sentry drones: 5 + 3 = 8.
    expect(ordnancePower([{ kind: "turrets", quantity: 3 }], DEFAULT_ORDNANCE_CATALOG)).toBe(42);
    expect(
      ordnancePower(
        [
          { kind: "turrets", quantity: 3 },
          { kind: "sentry_drones", quantity: 10 },
        ],
        DEFAULT_ORDNANCE_CATALOG
      )
    ).toBe(42 + 80);
  });

  it("weighs an unknown kind as ZERO rather than throwing (the repo rejects it first)", () => {
    expect(ordnancePower([{ kind: "space_hamsters", quantity: 99 }], DEFAULT_ORDNANCE_CATALOG)).toBe(0);
  });

  it("an empty field weighs nothing", () => {
    expect(ordnancePower([], DEFAULT_ORDNANCE_CATALOG)).toBe(0);
  });
});

describe("shipOrdnancePower", () => {
  it("is fighters ×2 + torps ×5", () => {
    expect(shipOrdnancePower({ fighters: 100, torps: 20 })).toBe(300);
    expect(shipOrdnancePower({ fighters: 0, torps: 0 })).toBe(0);
  });
});

describe("ordnanceAttackBaseWinChance", () => {
  it("is the un-swung power ratio", () => {
    expect(ordnanceAttackBaseWinChance(300, 100)).toBeCloseTo(0.75, 10);
    expect(ordnanceAttackBaseWinChance(100, 300)).toBeCloseTo(0.25, 10);
  });

  it("clamps to the same [0.05, 0.95] band the roll uses", () => {
    expect(ordnanceAttackBaseWinChance(10_000, 1)).toBe(0.95);
    expect(ordnanceAttackBaseWinChance(0, 10_000)).toBe(0.05);
  });

  it("a defenceless captain against an empty field is not divided by zero", () => {
    expect(ordnanceAttackBaseWinChance(0, 0)).toBe(0.05);
  });

  it("IS the swung roll with the swing dialled out — preview and attack agree", () => {
    // rng() === 0.5 ⇒ swing term (0.5 × 2 − 1) × attackSwing === 0.
    const rolled = ordnanceAttackWinChance(300, 100, DEFAULT_ORDNANCE_CATALOG, () => 0.5);
    expect(rolled).toBeCloseTo(ordnanceAttackBaseWinChance(300, 100), 10);
  });

  it("the quoted swing bounds the real roll on both sides", () => {
    const base = ordnanceAttackBaseWinChance(300, 100);
    const swing = DEFAULT_ORDNANCE_CATALOG.attackSwing;
    const low = ordnanceAttackWinChance(300, 100, DEFAULT_ORDNANCE_CATALOG, () => 0);
    const high = ordnanceAttackWinChance(300, 100, DEFAULT_ORDNANCE_CATALOG, () => 1);
    expect(low).toBeCloseTo(base - swing, 10);
    expect(high).toBeCloseTo(Math.min(0.95, base + swing), 10);
  });
});

describe("decay projection (gap #40 — stacks shrank with nothing explaining it)", () => {
  it("is the SAME floor-compounding step the daily job runs", () => {
    // The job's line was `Math.floor(q * (1 - rate))`. If this ever diverges,
    // the preview starts lying about the shrinkage — the whole point of #40.
    for (const q of [1, 7, 20, 63, 100, 999]) {
      for (const rate of [0.01, 0.02, 0.03, 0.5]) {
        expect(decayOrdnanceStep(q, rate)).toBe(Math.floor(q * (1 - rate)));
      }
    }
  });

  it("leaves non-decaying kinds alone (cloak fields run on expiresAt)", () => {
    const cloak = DEFAULT_ORDNANCE_CATALOG.types.find((t) => t.key === "cloak_fields")!;
    expect(cloak.decayPerDay).toBe(0);
    expect(decayOrdnanceStep(2, cloak.decayPerDay)).toBe(2);
    expect(projectOrdnanceDecay(2, cloak.decayPerDay, [1, 7, 30])).toEqual([]);
    expect(ordnanceDecayDaysToEmpty(2, cloak.decayPerDay)).toBeNull();
  });

  it("projects the horizons the client quotes, compounding day by day", () => {
    const mines = DEFAULT_ORDNANCE_CATALOG.types.find((t) => t.key === "mines")!;
    expect(mines.decayPerDay).toBe(0.02);
    const points = projectOrdnanceDecay(100, mines.decayPerDay, [1, 7, 30]);
    expect(points.map((p) => p.day)).toEqual([1, 7, 30]);
    expect(points[0]!.quantity).toBe(98);
    // Every quoted point equals the job run that many times — no closed form,
    // because floor() compounding is not (1 − r)^n.
    let q = 100;
    const expected: number[] = [];
    for (let day = 1; day <= 30; day++) {
      q = decayOrdnanceStep(q, mines.decayPerDay);
      if ([1, 7, 30].includes(day)) expected.push(q);
    }
    expect(points.map((p) => p.quantity)).toEqual(expected);
    // Monotonically shrinking, never negative.
    expect(points[2]!.quantity).toBeLessThan(points[1]!.quantity);
    expect(points[2]!.quantity).toBeGreaterThan(0);
  });

  it("stops projecting once the stack is gone rather than emitting zeros forever", () => {
    // A single mine is floored out by its first tick.
    expect(projectOrdnanceDecay(1, 0.02, [1, 7, 30])).toEqual([{ day: 1, quantity: 0 }]);
    expect(ordnanceDecayDaysToEmpty(1, 0.02)).toBe(1);
  });

  it("always reaches empty — floor decay can never stall on a survivor", () => {
    for (const rate of [0.01, 0.02, 0.03]) {
      for (const q of [1, 5, 50, 100, 500]) {
        const days = ordnanceDecayDaysToEmpty(q, rate);
        expect(days).not.toBeNull();
        // Replaying the job that many days really does empty the stack.
        let left = q;
        for (let d = 0; d < days!; d++) left = decayOrdnanceStep(left, rate);
        expect(left).toBe(0);
      }
    }
  });

  it("every decaying catalog kind has a finite lifetime at its sector cap", () => {
    for (const type of DEFAULT_ORDNANCE_CATALOG.types) {
      if (type.decayPerDay <= 0) continue;
      expect(ordnanceDecayDaysToEmpty(type.sectorCap, type.decayPerDay)).not.toBeNull();
    }
  });
});

describe("mine caps + owned-planet sector bonus (ruling 2026-09-22)", () => {
  const mines = DEFAULT_ORDNANCE_CATALOG.types.find((t) => t.key === "mines")!;

  it("ships playerCap 500 and a 50-mine owned-planet bonus on the sector total", () => {
    expect(mines.playerCap).toBe(500);
    expect(mines.ownedPlanetSectorBonus).toBe(50);
    expect(effectiveSectorCap(mines, false)).toBe(100);
    expect(effectiveSectorCap(mines, true)).toBe(150);
    // Kinds without the knob get no bonus.
    const turrets = DEFAULT_ORDNANCE_CATALOG.types.find((t) => t.key === "turrets")!;
    expect(effectiveSectorCap(turrets, true)).toBe(turrets.sectorCap);
  });

  it("headroom is the tighter of both ceilings, never negative", () => {
    expect(deployHeadroom(mines, { sectorDeployed: 20, playerDeployed: 0, ownsPlanetInSector: true }).remaining).toBe(130);
    expect(deployHeadroom(mines, { sectorDeployed: 20, playerDeployed: 0, ownsPlanetInSector: false }).remaining).toBe(80);
    expect(deployHeadroom(mines, { sectorDeployed: 0, playerDeployed: 480, ownsPlanetInSector: true }).remaining).toBe(20);
    // Over the plain cap already (an owner filled it) — a non-owner has zero room.
    expect(deployHeadroom(mines, { sectorDeployed: 140, playerDeployed: 0, ownsPlanetInSector: false }).remaining).toBe(0);
  });

  it("the loader validates the knob", () => {
    expect(validateOrdnanceCatalog(DEFAULT_ORDNANCE_CATALOG)).toEqual([]);
    const bad = (bonus: number) => ({
      ...DEFAULT_ORDNANCE_CATALOG,
      types: DEFAULT_ORDNANCE_CATALOG.types.map((t) => (t.key === "mines" ? { ...t, ownedPlanetSectorBonus: bonus } : t)),
    });
    expect(validateOrdnanceCatalog(bad(-1)).join()).toContain("ownedPlanetSectorBonus");
    expect(validateOrdnanceCatalog(bad(2.5)).join()).toContain("ownedPlanetSectorBonus");
    // Pre-knob stored configs (no field) keep validating.
    const legacy = {
      ...DEFAULT_ORDNANCE_CATALOG,
      types: DEFAULT_ORDNANCE_CATALOG.types.map(({ ownedPlanetSectorBonus: _drop, ...t }) => t),
    };
    expect(validateOrdnanceCatalog(legacy)).toEqual([]);
  });
});
