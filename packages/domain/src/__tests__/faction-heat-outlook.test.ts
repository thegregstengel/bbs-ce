import { describe, expect, it } from "vitest";
import { DEFAULT_BOUNTY_CONFIG, factionBountyAmount, factionHeatOutlook, settledHeatPatch } from "../bounty.js";

describe("faction heat outlook (#352)", () => {
  it("next step = the same √-stacking formula the heat writes use, one amount per tier", () => {
    const stats = { federationKills: 2, traderRobberies: 1 };
    const o = factionHeatOutlook(DEFAULT_BOUNTY_CONFIG, stats, "federation", 0);
    expect(o.heat).toBe(3);
    expect(o.nextHeat).toBe(4);
    expect(o.nextAmountByTier).toHaveLength(5);
    for (let t = 1; t <= 5; t++) {
      expect(o.nextAmountByTier[t - 1]).toBe(factionBountyAmount(DEFAULT_BOUNTY_CONFIG, t, 4));
    }
    // √4 = 2 → T1 = 500 × 1 × 2
    expect(o.nextAmountByTier[0]).toBe(1000);
    expect(o.cap).toBe(DEFAULT_BOUNTY_CONFIG.autoCap);
  });

  it("after settling, the next offence is priced as the first", () => {
    const stats = { pirateKills: 9 };
    const settled = { ...stats, ...settledHeatPatch(stats, "pirate_syndicate") };
    const o = factionHeatOutlook(DEFAULT_BOUNTY_CONFIG, settled, "pirate_syndicate", 0);
    expect(o.heat).toBe(0);
    expect(o.nextAmountByTier[0]).toBe(DEFAULT_BOUNTY_CONFIG.autoBase);
  });

  it("caps at autoCap", () => {
    const o = factionHeatOutlook(DEFAULT_BOUNTY_CONFIG, { pirateKills: 10_000 }, "pirate_syndicate", 0);
    expect(Math.max(...o.nextAmountByTier)).toBe(DEFAULT_BOUNTY_CONFIG.autoCap);
  });
});
