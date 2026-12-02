/**
 * Multi-level upgrade cost ladders + black-market Max (#587).
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_PLANET_CONFIG, structureCost, structureCostsThrough } from "../planets.js";
import { driveCostsThrough, driveStepCost, upgradeCostsThrough, upgradeLadder } from "../ship-catalog.js";
import { DEFAULT_SHIP_CATALOG } from "../ship-catalog-defaults.js";
import { blackMarketMaxBuyUnits } from "../smuggling.js";

describe("structureCostsThrough", () => {
  const C = DEFAULT_PLANET_CONFIG;

  it("sums each step from fromLevel exclusive through toLevel", () => {
    const jump = structureCostsThrough(C, "warehouse", 0, 3);
    expect(jump.steps.map((s) => s.level)).toEqual([1, 2, 3]);
    expect(jump.steps.map((s) => s.cost)).toEqual([
      structureCost(C, "warehouse", 1),
      structureCost(C, "warehouse", 2),
      structureCost(C, "warehouse", 3),
    ]);
    expect(jump.totalCost).toBe(jump.steps.reduce((n, s) => n + s.cost, 0));
  });

  it("returns empty when toLevel is not above fromLevel", () => {
    expect(structureCostsThrough(C, "factory", 4, 4)).toEqual({ steps: [], totalCost: 0 });
    expect(structureCostsThrough(C, "factory", 5, 3)).toEqual({ steps: [], totalCost: 0 });
  });
});

describe("driveCostsThrough", () => {
  const d = DEFAULT_SHIP_CATALOG.drives;

  it("prices warp install + upgrades through a target level", () => {
    const jump = driveCostsThrough(d, "warp", 0, 3);
    expect(jump.steps).toEqual([
      { level: 1, cost: driveStepCost(d, "warp", 1) },
      { level: 2, cost: driveStepCost(d, "warp", 2) },
      { level: 3, cost: driveStepCost(d, "warp", 3) },
    ]);
    expect(jump.totalCost).toBe(jump.steps.reduce((n, s) => n + s.cost, 0));
  });

  it("prices only remaining warp steps from an installed level", () => {
    const jump = driveCostsThrough(d, "warp", 2, 4);
    expect(jump.steps.map((s) => s.level)).toEqual([3, 4]);
  });

  it("tesseract is install-only at level 1", () => {
    expect(driveCostsThrough(d, "tesseract", 0, 1).totalCost).toBe(d.tesseract.installCost);
    expect(driveCostsThrough(d, "tesseract", 0, 2)).toEqual({ steps: [], totalCost: 0 });
  });
});

describe("upgradeCostsThrough", () => {
  const hull =
    DEFAULT_SHIP_CATALOG.classes.find((c) => c.key === "starter_scout") ?? DEFAULT_SHIP_CATALOG.classes[0]!;

  it("sums rung costs and gains through a target tier", () => {
    const ladder = upgradeLadder(hull, "holds");
    const jump = upgradeCostsThrough(hull, "holds", 0, 3);
    expect(jump.steps).toEqual(ladder.slice(0, 3));
    expect(jump.totalCost).toBe(ladder[0]!.cost + ladder[1]!.cost + ladder[2]!.cost);
    expect(jump.totalGain).toBe(ladder[0]!.gain + ladder[1]!.gain + ladder[2]!.gain);
  });
});

describe("blackMarketMaxBuyUnits", () => {
  it("clamps to the tightest of credits, holds, and txn cap", () => {
    expect(
      blackMarketMaxBuyUnits({
        credits: 100_000,
        unitPrice: 1_000,
        freeHolds: 40,
        volumePerUnit: 2,
        maxUnitsPerTxn: 30,
      })
    ).toBe(20); // holds: 40/2 = 20 beats txn 30 and credits 100
  });

  it("respects the catalog txn cap when holds and credits allow more", () => {
    expect(
      blackMarketMaxBuyUnits({
        credits: 1_000_000,
        unitPrice: 100,
        freeHolds: 500,
        volumePerUnit: 1,
        maxUnitsPerTxn: 30,
      })
    ).toBe(30);
  });

  it("returns 0 when nothing fits (no Math.max(1) floor)", () => {
    expect(
      blackMarketMaxBuyUnits({
        credits: 50,
        unitPrice: 100,
        freeHolds: 10,
        volumePerUnit: 1,
        maxUnitsPerTxn: 50,
      })
    ).toBe(0);
    expect(
      blackMarketMaxBuyUnits({
        credits: 10_000,
        unitPrice: 100,
        freeHolds: 0,
        volumePerUnit: 1,
        maxUnitsPerTxn: 50,
      })
    ).toBe(0);
  });
});
