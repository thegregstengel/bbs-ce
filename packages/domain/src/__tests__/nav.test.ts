/** Nav rules — parity with v1 moveV1/scanV1/useWormholeV1 constants and behavior. */
import { describe, expect, it } from "vitest";
import {
  MOVE_TURN_COST,
  TESSERACT_TURN_COST,
  WORMHOLE_TURN_COST,
  UNSTABLE_WORMHOLE_SCATTER_CHANCE,
  scanTurnCost,
  explorationXp,
  resolveWormholeExit,
  starNavDetailTier,
  starNavRange,
  starNavSeesGhostContacts,
  bearingFromDelta,
  STARNAV_GHOST_CONTACT_LEVEL,
  canWarpToSector,
} from "../nav.js";
import {
  DEFAULT_TURN_COSTS_CONFIG,
  provisionQuote,
  provisionUnitPrice,
  validateTurnCostsConfig,
  type TurnCostsConfig,
} from "../progression.js";

describe("turn costs", () => {
  it("matches v1: move 1, wormhole 1, tesseract 25, scan = radius (1-3)", () => {
    expect(MOVE_TURN_COST).toBe(1);
    expect(WORMHOLE_TURN_COST).toBe(1);
    expect(TESSERACT_TURN_COST).toBe(25);
    expect([1, 2, 3].map((r) => scanTurnCost(r))).toEqual([1, 2, 3]);
  });

  it("scan cost scales by the configured per-radius rate", () => {
    expect(scanTurnCost(2, 3)).toBe(6);
    expect(scanTurnCost(3, 0)).toBe(0);
  });

  it("rejects out-of-range scan radii", () => {
    for (const bad of [0, 4, 1.5, -1]) expect(() => scanTurnCost(bad)).toThrow(RangeError);
  });
});

describe("the turn-cost catalog (progression §5 leg 4)", () => {
  it("GOLDEN: the default catalog IS the previous hardcoded values — drift here is a gameplay change", () => {
    expect(DEFAULT_TURN_COSTS_CONFIG).toEqual({
      costs: {
        move: 1,
        wormhole: 1,
        trade: 1,
        combat: 1,
        ordnanceDeploy: 1,
        ordnanceAttack: 1,
        ordnanceRecover: 1, // #371 own-field recovery
        ordnanceSweep: 1, // #371 Patrol-line sweep (torps are the per-mine cost)
        smuggleBuy: 1,
        smuggleSell: 1,
        // Trader NPC verbs (mercenaries & trader-interactions spec §4/§5);
        // hiring a retinue is a port service, so it costs credits not turns.
        npcTrade: 1,
        npcRob: 1,
        mercHire: 0,
        fleetStrike: 1,
        captureFollowup: 1,
        planetLayMines: 1, // planet-sector-defense spec §7 (2026-08-04)
        planetLoadArmory: 1, // #376 planet armory load
        tesseract: 25,
        scanPerRadius: 1,
        landmarkInteract: 0, // shipped free (spec §5 tables ruins 2 — season knob)
        repair: 0, // shipped free (v1 repairV1; spec §5 tables repair 2 — season knob)
        beaconDestroy: 1, // v1 navRemoveBeaconV1 — recalling YOUR own stays free
        jettisonWorkers: 0, // v1 jettisonWorkersV1 charged no turns — season knob
      },
      cycleLengthHours: 4,
      maxTurns: 250,
      // #337: banked turns ship DARK — the default regime is the old reset.
      regenMode: "reset",
      turnsPerCycle: 250,
      provisionRate: 800,
      // #369: provisions are a scaling sink — 800 × 1.5ⁿ, 20 per cycle.
      provisionMaxPerCycle: 20,
      provisionPriceGrowth: 1.5,
    });
    expect(validateTurnCostsConfig(DEFAULT_TURN_COSTS_CONFIG)).toEqual([]);
  });

  it("#369: provisions escalate per turn within a cycle (800 × 1.5ⁿ)", () => {
    expect([0, 1, 2, 3, 4].map((n) => provisionUnitPrice(DEFAULT_TURN_COSTS_CONFIG, n))).toEqual([800, 1200, 1800, 2700, 4050]);
    expect(provisionQuote(DEFAULT_TURN_COSTS_CONFIG, 0, 5)).toBe(10_550);
    expect(provisionQuote(DEFAULT_TURN_COSTS_CONFIG, 3, 2)).toBe(2700 + 4050);
    // Flat legacy pricing is growth 1.
    expect(provisionQuote({ provisionRate: 800, provisionPriceGrowth: 1 }, 7, 5)).toBe(4000);
    expect(validateTurnCostsConfig({ ...DEFAULT_TURN_COSTS_CONFIG, provisionPriceGrowth: 0.9 })).toHaveLength(1);
  });

  it("rejects unknown action keys (a typo'd override must not silently no-op)", () => {
    const config = {
      ...DEFAULT_TURN_COSTS_CONFIG,
      costs: { ...DEFAULT_TURN_COSTS_CONFIG.costs, warp: 2 },
    } as unknown as TurnCostsConfig;
    expect(validateTurnCostsConfig(config)).toEqual([expect.stringContaining('unknown action "warp"')]);
  });

  it("rejects missing required keys and non-integer/negative costs", () => {
    const { tesseract: _dropped, ...withoutTesseract } = DEFAULT_TURN_COSTS_CONFIG.costs;
    expect(
      validateTurnCostsConfig({ ...DEFAULT_TURN_COSTS_CONFIG, costs: withoutTesseract as TurnCostsConfig["costs"] })
    ).toEqual([expect.stringContaining("tesseract must be a non-negative integer")]);
    expect(
      validateTurnCostsConfig({
        ...DEFAULT_TURN_COSTS_CONFIG,
        costs: { ...DEFAULT_TURN_COSTS_CONFIG.costs, scanPerRadius: -1 },
      })
    ).toEqual([expect.stringContaining("scanPerRadius")]);
  });

  it("requires cycleLengthHours to divide 24 (the grid is anchored at UTC midnight)", () => {
    for (const ok of [1, 2, 3, 4, 6, 8, 12, 24]) {
      expect(validateTurnCostsConfig({ ...DEFAULT_TURN_COSTS_CONFIG, cycleLengthHours: ok })).toEqual([]);
    }
    for (const bad of [0, 5, 7, 9, 10, 16, 25, 2.5]) {
      expect(validateTurnCostsConfig({ ...DEFAULT_TURN_COSTS_CONFIG, cycleLengthHours: bad })).toEqual([
        expect.stringContaining("cycleLengthHours must divide 24"),
      ]);
    }
  });

  it("rejects bad provisions knobs", () => {
    expect(validateTurnCostsConfig({ ...DEFAULT_TURN_COSTS_CONFIG, provisionMaxPerCycle: 1.5 })).toEqual([
      expect.stringContaining("provisionMaxPerCycle"),
    ]);
    expect(validateTurnCostsConfig({ ...DEFAULT_TURN_COSTS_CONFIG, provisionRate: -1 })).toEqual([
      expect.stringContaining("provisionRate"),
    ]);
  });
});

describe("explorationXp", () => {
  it("awards v1's 10/+25/+50/+100 stack", () => {
    expect(explorationXp({ hasPort: false, hasPlanet: false, hasLandmark: false })).toBe(10);
    expect(explorationXp({ hasPort: true, hasPlanet: false, hasLandmark: false })).toBe(35);
    expect(explorationXp({ hasPort: true, hasPlanet: true, hasLandmark: true })).toBe(185);
  });

  it("scales by galaxy multiplier and floors (v1 #1060)", () => {
    expect(explorationXp({ hasPort: true, hasPlanet: false, hasLandmark: false }, 1.5)).toBe(52); // floor(35*1.5)
    expect(explorationXp({ hasPort: false, hasPlanet: false, hasLandmark: false }, 0.5)).toBe(5);
  });
});

describe("resolveWormholeExit", () => {
  const stable = { fromSector: 10, toSector: 900, bidirectional: true, stable: true };

  it("traverses both directions when bidirectional", () => {
    expect(resolveWormholeExit(stable, 10, () => 0.99, 1000)).toEqual({ kind: "exit", sector: 900, scattered: false });
    expect(resolveWormholeExit(stable, 900, () => 0.99, 1000)).toEqual({ kind: "exit", sector: 10, scattered: false });
  });

  it("rejects reverse transit on one-way wormholes and unrelated sectors", () => {
    const oneWay = { ...stable, bidirectional: false };
    expect(resolveWormholeExit(oneWay, 900, () => 0.5, 1000).kind).toBe("invalid");
    expect(resolveWormholeExit(stable, 42, () => 0.5, 1000).kind).toBe("invalid");
  });

  it("scatters unstable wormholes at the v1 20% rate, uniformly over the galaxy", () => {
    const unstable = { ...stable, stable: false };
    // rng below threshold → scatter; second draw picks the sector.
    const rolls = [0.1, 0.5];
    const result = resolveWormholeExit(unstable, 10, () => rolls.shift()!, 1000);
    expect(result).toEqual({ kind: "exit", sector: 500, scattered: true });
    // rng above threshold → normal exit.
    expect(resolveWormholeExit(unstable, 10, () => UNSTABLE_WORMHOLE_SCATTER_CHANCE, 1000)).toEqual({
      kind: "exit",
      sector: 900,
      scattered: false,
    });
  });
});

describe("StarNav detail tiers", () => {
  it("resolves every effective level 0..7 — sensor perks push past the table's top row", () => {
    // Table rows: L0 blind, L5 = full/full/poi. sensor_mastery (+1) makes an
    // installed L5 drive an EFFECTIVE 6 — which used to fall off the end and
    // report every hop "empty" (playtest 2026-08-03).
    expect([1, 2, 3].map((h) => starNavDetailTier(0, h))).toEqual(["empty", "empty", "empty"]);
    expect([1, 2, 3].map((h) => starNavDetailTier(3, h))).toEqual(["poi", "empty", "empty"]);
    expect([1, 2, 3].map((h) => starNavDetailTier(5, h))).toEqual(["full", "full", "poi"]);
    for (const level of [6, 7]) {
      expect([1, 2, 3].map((h) => starNavDetailTier(level, h))).toEqual(["full", "full", "poi"]);
      expect(starNavRange(level)).toBe(3);
    }
    // Off-range hops and nonsense levels stay "empty" rather than throwing.
    expect(starNavDetailTier(5, 4)).toBe("empty");
    expect(starNavDetailTier(-1, 1)).toBe("empty");
  });
});

describe("ghost contacts + bearings (gap #38 — the sweep lost its outer ring)", () => {
  it("gates the ghost ring to the top tiers, where range has already capped out", () => {
    expect(STARNAV_GHOST_CONTACT_LEVEL).toBe(4);
    for (const level of [0, 1, 2, 3]) expect(starNavSeesGhostContacts(level)).toBe(false);
    for (const level of [4, 5, 6]) expect(starNavSeesGhostContacts(level)).toBe(true);
    // The gate sits ABOVE the range cap on purpose: 3, 4 and 5 all sweep 3
    // hops, so the ring is what the last two upgrades actually buy.
    expect(starNavRange(3)).toBe(starNavRange(5));
    // Fractional effective levels floor rather than round up.
    expect(starNavSeesGhostContacts(3.9)).toBe(false);
  });

  it("reads the 8 compass points off a grid delta (grid Y grows SOUTH)", () => {
    expect(bearingFromDelta(1, 0)).toBe("E");
    expect(bearingFromDelta(0, -1)).toBe("N");
    expect(bearingFromDelta(0, 1)).toBe("S");
    expect(bearingFromDelta(-1, 0)).toBe("W");
    expect(bearingFromDelta(3, -3)).toBe("NE");
    expect(bearingFromDelta(-2, -2)).toBe("NW");
    expect(bearingFromDelta(-5, 5)).toBe("SW");
    expect(bearingFromDelta(4, 4)).toBe("SE");
    // Magnitude never matters, only direction.
    expect(bearingFromDelta(100, 0)).toBe(bearingFromDelta(1, 0));
    // A sector has no bearing from itself.
    expect(bearingFromDelta(0, 0)).toBeNull();
  });

  it("never returns an unlabelled bearing for any delta on the grid", () => {
    const valid = new Set(["N", "NE", "E", "SE", "S", "SW", "W", "NW"]);
    for (let dx = -6; dx <= 6; dx++) {
      for (let dy = -6; dy <= 6; dy++) {
        const bearing = bearingFromDelta(dx, dy);
        if (dx === 0 && dy === 0) expect(bearing).toBeNull();
        else expect(valid.has(bearing!)).toBe(true);
      }
    }
  });
});

describe("canWarpToSector (#584 corp planet buoy)", () => {
  it("allows a personal visit, a corp-planet buoy, or both — never neither", () => {
    expect(canWarpToSector({ visited: true, corpPlanetBuoy: false })).toBe(true);
    expect(canWarpToSector({ visited: false, corpPlanetBuoy: true })).toBe(true);
    expect(canWarpToSector({ visited: true, corpPlanetBuoy: true })).toBe(true);
    expect(canWarpToSector({ visited: false, corpPlanetBuoy: false })).toBe(false);
  });
});
