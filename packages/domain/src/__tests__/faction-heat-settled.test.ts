import { describe, expect, it } from "vitest";
import { factionHeatCount, settledHeatPatch } from "../bounty.js";

describe("settled faction heat (#411)", () => {
  it("heat counts only offences past the settled baseline, per faction", () => {
    const stats = { federationKills: 4, traderRobberies: 2, pirateKills: 3 };
    expect(factionHeatCount(stats, "federation")).toBe(6);
    const settled = { ...stats, ...settledHeatPatch(stats, "federation") };
    expect(factionHeatCount(settled, "federation")).toBe(0);
    expect(factionHeatCount(settled, "pirate_syndicate")).toBe(3); // the other board is untouched
    expect(factionHeatCount({ ...settled, federationKills: 5 }, "federation")).toBe(1);
  });

  it("never goes negative", () => {
    expect(factionHeatCount({ federationKills: 1, federationHeatPaid: 9 }, "federation")).toBe(0);
  });
});
