/**
 * NPC tables — diplomacy outs (surrender/jettison math) + the mid-warp
 * encounter path: forced spawns and real-alignment aggression (v1 treated
 * everyone as neutral mid-warp — that quirk stays dead).
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_NPC_TABLES,
  contrabandOnlyTake,
  encounterOutsOf,
  proportionalCargoTake,
  rollAggression,
  rollForcedEncounter,
  canForceWarpInterruptEncounter,
  seededRng,
  surrenderTake,
  validateNpcTables,
  type NpcTablesConfig,
} from "../index.js";

const OUTS = DEFAULT_NPC_TABLES.encounterOuts!;

describe("encounter outs config", () => {
  it("launch defaults: 30% surrender, 10% wallet capped at 5k, 25% jettison — and they validate", () => {
    expect(OUTS).toEqual({
      surrenderCargoFraction: 0.3,
      surrenderWalletFraction: 0.1,
      surrenderWalletCap: 5_000,
      jettisonCargoFraction: 0.25,
    });
    expect(validateNpcTables(DEFAULT_NPC_TABLES)).toEqual([]);
  });

  it("configs seeded before the block landed fall back to defaults (and still validate)", () => {
    const legacy = structuredClone(DEFAULT_NPC_TABLES) as NpcTablesConfig;
    delete legacy.encounterOuts;
    expect(validateNpcTables(legacy)).toEqual([]);
    expect(encounterOutsOf(legacy)).toEqual(OUTS);
  });

  it("the validator catches out-of-range fractions and a negative cap", () => {
    const broken = structuredClone(DEFAULT_NPC_TABLES);
    broken.encounterOuts!.surrenderCargoFraction = 1.5;
    broken.encounterOuts!.jettisonCargoFraction = -0.1;
    broken.encounterOuts!.surrenderWalletCap = -1;
    const errors = validateNpcTables(broken);
    expect(errors.some((e) => e.includes("surrenderCargoFraction"))).toBe(true);
    expect(errors.some((e) => e.includes("jettisonCargoFraction"))).toBe(true);
    expect(errors.some((e) => e.includes("surrenderWalletCap"))).toBe(true);
  });
});

describe("proportionalCargoTake", () => {
  it("takes round(total × fraction) spread proportionally, largest remainder first", () => {
    // total 16 × 0.3 = 4.8 → 5 units; floors [3,1,0], the 1.5-remainder lot gets the extra.
    expect(proportionalCargoTake([{ units: 10 }, { units: 5 }, { units: 1 }], 0.3)).toEqual([3, 2, 0]);
  });

  it("rounding: a single tiny lot rounds down to zero taken", () => {
    expect(proportionalCargoTake([{ units: 1 }], 0.3)).toEqual([0]);
    expect(proportionalCargoTake([{ units: 2 }], 0.3)).toEqual([1]); // 0.6 rounds up
  });

  it("fraction 1 takes every unit; fraction 0 and empty holds take nothing", () => {
    expect(proportionalCargoTake([{ units: 7 }, { units: 3 }], 1)).toEqual([7, 3]);
    expect(proportionalCargoTake([{ units: 7 }, { units: 3 }], 0)).toEqual([0, 0]);
    expect(proportionalCargoTake([], 0.3)).toEqual([]);
  });

  it("never takes more than a lot holds and the total is exact across many shapes", () => {
    const rng = seededRng(42);
    for (let trial = 0; trial < 200; trial++) {
      const lots = Array.from({ length: 1 + Math.floor(rng() * 5) }, () => ({ units: Math.floor(rng() * 30) }));
      const fraction = Math.round(rng() * 100) / 100;
      const take = proportionalCargoTake(lots, fraction);
      const total = lots.reduce((s, l) => s + l.units, 0);
      expect(take.reduce((a, b) => a + b, 0)).toBe(Math.min(total, Math.round(total * fraction)));
      take.forEach((t, i) => {
        expect(t).toBeGreaterThanOrEqual(0);
        expect(t).toBeLessThanOrEqual(lots[i]!.units);
      });
    }
  });
});

describe("surrenderTake", () => {
  it("holds with ANYTHING in them (contraband included): cargo taken, wallet untouched", () => {
    const { cargoTake, creditsTake } = surrenderTake([{ units: 10 }, { units: 6 }], 100_000, OUTS);
    expect(cargoTake).toEqual([3, 2]); // round(16 × 0.3) = 5
    expect(creditsTake).toBe(0); // never both
  });

  it("EMPTY holds: 10% of wallet capped at 5,000 — and no cargo touched", () => {
    expect(surrenderTake([], 100_000, OUTS)).toEqual({ cargoTake: [], creditsTake: 5_000 }); // capped
    expect(surrenderTake([], 20_000, OUTS)).toEqual({ cargoTake: [], creditsTake: 2_000 }); // 10%
    expect(surrenderTake([], 15, OUTS)).toEqual({ cargoTake: [], creditsTake: 1 }); // floor(1.5)
    expect(surrenderTake([], 0, OUTS)).toEqual({ cargoTake: [], creditsTake: 0 });
  });

  it("zero-unit lots count as empty holds (wallet branch)", () => {
    expect(surrenderTake([{ units: 0 }], 50_000, OUTS)).toEqual({ cargoTake: [0], creditsTake: 5_000 });
  });
});

describe("contrabandOnlyTake (patrol jettison)", () => {
  it("dumps ALL contraband units and not one legitimate unit", () => {
    const lots = [
      { units: 10, contraband: false },
      { units: 5, contraband: true },
      { units: 3, contraband: false },
      { units: 2, contraband: true },
    ];
    expect(contrabandOnlyTake(lots)).toEqual([0, 5, 0, 2]);
    expect(contrabandOnlyTake([{ units: 9, contraband: false }])).toEqual([0]);
    expect(contrabandOnlyTake([])).toEqual([]);
  });
});

describe("mid-warp encounter rolls use real state", () => {
  it("rollAggression: a pirate-aligned player (< −300) is NEVER ambushed, any rng", () => {
    for (let i = 0; i <= 100; i++) {
      const rng = () => i / 101; // sweep the whole unit interval
      expect(rollAggression(DEFAULT_NPC_TABLES, "PIRATE", { alignment: -301 }, "pirate", rng)).toBe(false);
      expect(rollAggression(DEFAULT_NPC_TABLES, "PIRATE", { alignment: -301 }, "unincorporated", rng)).toBe(false);
    }
    // Sanity: the same rolls CAN ambush a fed-aligned player.
    expect(rollAggression(DEFAULT_NPC_TABLES, "PIRATE", { alignment: 301 }, "pirate", () => 0.5)).toBe(true);
  });

  it("rollForcedEncounter skips the rate gate: a spawn even where rollEncounter's odds are 3%", () => {
    const roll = rollForcedEncounter(
      DEFAULT_NPC_TABLES,
      { region: "middle", territory: "unincorporated" },
      {},
      () => 0.999 // would fail every rate check in rollEncounter
    );
    expect(roll).not.toBeNull();
    expect(roll!.npcType).toBe("PIRATE"); // priority order holds
  });

  it("forced spawns honor territory blocks and zeroed regions; density optional", () => {
    const t = DEFAULT_NPC_TABLES;
    // Federation territory blocks pirates; patrols spawn instead (priority order).
    const fed = rollForcedEncounter(t, { region: "middle", territory: "federation" }, {}, seededRng(1));
    expect(fed!.npcType).toBe("PATROL");
    // Pirate territory blocks patrols; pirates capped out → traders (density honored by default).
    const capped = rollForcedEncounter(t, { region: "middle", territory: "pirate" }, { PIRATE: 3 }, seededRng(1));
    expect(capped!.npcType).toBe("TRADER");
    // Everyone capped → nothing to force under default density rules.
    expect(rollForcedEncounter(t, { region: "middle", territory: "unincorporated" }, { PIRATE: 3, PATROL: 2, TRADER: 2 }, seededRng(1))).toBeNull();
    // Warp interrupt ignores density — crowded sector still yields the contact.
    const interrupt = rollForcedEncounter(
      t,
      { region: "middle", territory: "unincorporated" },
      { PIRATE: 3, PATROL: 2, TRADER: 2 },
      seededRng(1),
      { ignoreDensity: true }
    );
    expect(interrupt).not.toBeNull();
    expect(interrupt!.npcType).toBe("PIRATE");
    // Writ/transponder: exclude PATROL → next legal type in Fed space.
    const waved = rollForcedEncounter(
      t,
      { region: "middle", territory: "federation" },
      {},
      seededRng(1),
      { ignoreDensity: true, excludeTypes: ["PATROL"] }
    );
    expect(waved!.npcType).toBe("TRADER");
    // outer_rim zeroes the PATROL region multiplier → pirates blocked by territory, patrols by region, traders spawn.
    const rim = rollForcedEncounter(t, { region: "outer_rim", territory: "federation" }, {}, seededRng(1));
    expect(rim!.npcType).toBe("TRADER");
  });

  it("canForceWarpInterruptEncounter mirrors ignore-density + excludeTypes", () => {
    const t = DEFAULT_NPC_TABLES;
    expect(canForceWarpInterruptEncounter(t, { region: "middle", territory: "unincorporated" })).toBe(true);
    // Fed space with patrols excluded and traders legal → still possible.
    expect(canForceWarpInterruptEncounter(t, { region: "middle", territory: "federation" }, { excludeTypes: ["PATROL"] })).toBe(true);
  });
});
