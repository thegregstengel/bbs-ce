/**
 * Roles — meta-social spec §6 golden tests (spec §7 invariant 5):
 * derived thresholds exact, smuggler tier moves ONLY with contraband sales,
 * perk values capped, and the perk carrier functions honor their floors.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_ROLES_CONFIG,
  ROLE_BRANCHES,
  ROLE_DRIVING_STATS,
  deriveRoles,
  explorerWarpDiscount,
  fighterCombatBonus,
  roleTierFor,
  smugglerScanReduction,
  traderTaxReduction,
  validateRolesConfig,
} from "../roles.js";
import { DEFAULT_SMUGGLING_CONFIG, patrolScanChance } from "../smuggling.js";
import { warpTurnCost } from "../nav.js";

describe("roles config (spec §6 defaults)", () => {
  it("the shipped defaults validate", () => {
    expect(validateRolesConfig(DEFAULT_ROLES_CONFIG)).toEqual([]);
  });

  it("rejects short ladders, non-ascending thresholds, and out-of-range caps", () => {
    const bad = structuredClone(DEFAULT_ROLES_CONFIG);
    bad.trader.thresholds = [15, 40, 90, 175];
    expect(validateRolesConfig(bad).join("\n")).toContain("exactly 5 thresholds");

    const unsorted = structuredClone(DEFAULT_ROLES_CONFIG);
    unsorted.fighter.thresholds = [4, 12, 12, 60, 110];
    expect(validateRolesConfig(unsorted).join("\n")).toContain("strictly ascend");

    const greedy = structuredClone(DEFAULT_ROLES_CONFIG);
    greedy.fighter.combatBonusCap = 0.5;
    expect(validateRolesConfig(greedy).join("\n")).toContain("combat bonus cap");
  });
});

describe("tier derivation (spec §6 table, thresholds inclusive)", () => {
  it("tier boundaries are exact for every branch", () => {
    for (const branch of ROLE_BRANCHES) {
      const thresholds = DEFAULT_ROLES_CONFIG[branch].thresholds;
      expect(roleTierFor(thresholds, 0)).toBe(0);
      thresholds.forEach((t, i) => {
        expect(roleTierFor(thresholds, t - 1)).toBe(i); // one short: previous tier
        expect(roleTierFor(thresholds, t)).toBe(i + 1); // exactly at: earns it
      });
      expect(roleTierFor(thresholds, thresholds[4]! * 10)).toBe(5); // caps at 5
    }
  });

  it("each branch reads ITS driving stat — the smuggler retarget is contraband volume", () => {
    expect(ROLE_DRIVING_STATS.smuggler).toBe("contrabandSold");
    // A murderous alignment-shifter with zero sales stays smuggler tier 0 (the v1 bug, fixed).
    const killer = deriveRoles({ kills: 999, tradesCompleted: 999, sectorsExplored: 999 });
    expect(killer.smuggler).toBe(0);
    expect(killer.fighter).toBe(5);
    // Smuggler tier moves ONLY with contraband sales.
    expect(deriveRoles({ contrabandSold: 180 }).smuggler).toBe(3);
    expect(deriveRoles({ contrabandSold: 180 }).fighter).toBe(0);
  });
});

describe("perk values (spec §6 perk column)", () => {
  it("trader: −0.4pp/tier to the 2pp cap", () => {
    expect(traderTaxReduction(DEFAULT_ROLES_CONFIG, {})).toBe(0);
    expect(traderTaxReduction(DEFAULT_ROLES_CONFIG, { tradesCompleted: 40 })).toBeCloseTo(0.008);
    expect(traderTaxReduction(DEFAULT_ROLES_CONFIG, { tradesCompleted: 300 })).toBeCloseTo(0.02);
  });

  it("smuggler: −2pp/tier capped at −8pp (tier 5 would be −10 uncapped)", () => {
    expect(smugglerScanReduction(DEFAULT_ROLES_CONFIG, { contrabandSold: 25 })).toBeCloseTo(0.02);
    expect(smugglerScanReduction(DEFAULT_ROLES_CONFIG, { contrabandSold: 350 })).toBeCloseTo(0.08);
    expect(smugglerScanReduction(DEFAULT_ROLES_CONFIG, { contrabandSold: 600 })).toBeCloseTo(0.08); // cap
  });

  it("fighter: +1%/tier to the +5% cap", () => {
    expect(fighterCombatBonus(DEFAULT_ROLES_CONFIG, { kills: 12 })).toBeCloseTo(0.02);
    expect(fighterCombatBonus(DEFAULT_ROLES_CONFIG, { kills: 110 })).toBeCloseTo(0.05);
  });

  it("explorer: −1/−1/−2/−2/−3 warp turns at tiers 1..5 (absolute per tier)", () => {
    expect(explorerWarpDiscount(DEFAULT_ROLES_CONFIG, {})).toBe(0);
    expect(explorerWarpDiscount(DEFAULT_ROLES_CONFIG, { sectorsExplored: 20 })).toBe(1);
    expect(explorerWarpDiscount(DEFAULT_ROLES_CONFIG, { sectorsExplored: 140 })).toBe(2);
    expect(explorerWarpDiscount(DEFAULT_ROLES_CONFIG, { sectorsExplored: 500 })).toBe(3);
  });
});

describe("perk carriers (the single consumption sites)", () => {
  it("patrolScanChance subtracts the role reduction but never breaks the floor", () => {
    const base = patrolScanChance(DEFAULT_SMUGGLING_CONFIG, { goodsCloak: false, stealthPlating: false });
    expect(patrolScanChance(DEFAULT_SMUGGLING_CONFIG, { goodsCloak: false, stealthPlating: false }, 0.08)).toBeCloseTo(base - 0.08);
    // Full counter stack + role reduction pins at the floor, not below.
    expect(patrolScanChance(DEFAULT_SMUGGLING_CONFIG, { goodsCloak: true, stealthPlating: true }, 0.08)).toBe(
      DEFAULT_SMUGGLING_CONFIG.patrolScanFloor
    );
  });

  it("warpTurnCost stacks the explorer discount with the optimizer under the same floor of 1", () => {
    expect(warpTurnCost(10, 1, false, 3)).toBe(7);
    expect(warpTurnCost(10, 1, true, 3)).toBe(10 - 1 - 3);
    expect(warpTurnCost(2, 1, true, 3)).toBe(1); // never free
    expect(warpTurnCost(10, 1, false, 0)).toBe(10); // no role, no change
  });
});
