/** Wanted card copy (#352): heat, the next √ step, where to settle, no decay. */
import { describe, expect, it } from "vitest";
import { formatWantedStatus, type WantedStatusRow } from "../wantedStatus";

const base: WantedStatusRow = {
  faction: "federation",
  bountyAmount: 6_000,
  heat: 3,
  next: { heat: 4, amountByTier: [1_000, 2_000, 4_000, 8_000, 16_000] },
  formula: { base: 500, tierMultipliers: [1, 2, 4, 8, 16], cap: 500_000 },
  shootOnSight: true,
  settleAt: { portName: "Stardock", sectorNumber: 0, refusesDocking: true, settleAllowedWhenRefused: true, arrestOnDock: true },
  decays: false,
};

describe("formatWantedStatus", () => {
  it("explains heat, the next step, and the formula", () => {
    const copy = formatWantedStatus(base);
    const text = copy.lines.join("\n");
    expect(copy.amount).toBe(6_000);
    expect(text).toContain("3 offences");
    expect(text).toContain("heat 4");
    expect(text).toContain("1,000 cr");
    expect(text).toContain("16,000 cr");
    expect(text).toContain("√heat");
    expect(text).toContain("does not cool off");
  });

  it("says where to settle, and that a refusing capital still takes the payment", () => {
    const copy = formatWantedStatus(base);
    expect(copy.lines.join("\n")).toContain("Stardock (sector 0)");
    expect(copy.warnings.join("\n")).toContain("attack on sight");
    expect(copy.warnings.join("\n")).toContain("still let you in to pay");
  });

  it("heat that cools (#415): the period, the next step's wait, and the threshold", () => {
    const now = new Date("2026-10-07T12:00:00Z");
    const copy = formatWantedStatus(
      {
        ...base,
        decays: true,
        halfLifeHours: 72,
        nextDecayAt: "2026-10-07T17:12:30Z",
        shootOnSightEndsAt: "2026-10-10T14:00:00Z",
        shootOnSightHeat: 2,
      },
      now
    );
    const text = copy.lines.join("\n");
    expect(text).not.toContain("does not cool off");
    expect(text).toContain("Heat halves every 3 days");
    expect(text).toContain("next drop in 5h 12m");
    expect(text).toContain("stop shooting on sight in 3d 2h");
    expect(text).toContain("lapses at zero");
    expect(copy.warnings.join("\n")).toContain("heat is above 2");
  });

  it("hides an unvisited capital's sector and drops shoot-on-sight without a warrant", () => {
    const copy = formatWantedStatus({
      ...base,
      faction: "pirate",
      bountyAmount: 0,
      shootOnSight: false,
      settleAt: { ...base.settleAt, portName: "Pirate Haven", sectorNumber: null, refusesDocking: false, arrestOnDock: false },
    });
    expect(copy.warnings).toEqual([]);
    expect(copy.lines.join("\n")).toContain("sector unknown");
    expect(copy.lines.join("\n")).toContain("no live warrant");
  });
});
