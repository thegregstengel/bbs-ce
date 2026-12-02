/** #353 planet build payback + #362 held-port P&L — projections call the ticks' own functions. */
import { describe, expect, it } from "vitest";
import { DEFAULT_PLANET_CONFIG, exportDividend, planetProduction, populationCapFor, structureLevelCap } from "../planets.js";
import { DEFAULT_CAPTURE_CONFIG, heldPortTaxSkim, heldPortTickNet, splitPortLevy } from "../capture.js";
import {
  PAYBACK_HORIZON_DAYS,
  heldPortPnl,
  planetCycleIncome,
  projectStructurePayback,
  projectTradingPostPayback,
} from "../payback.js";

const cfg = DEFAULT_PLANET_CONFIG;
const values = { fuel: 20, organics: 30, equipment: 60 };
const full = { structures: {}, population: 500, populationCap: 500, region: "middle" as const };

describe("planetCycleIncome", () => {
  it("is the tick's dividend on landed output plus the units at the given values", () => {
    const r = planetCycleIncome(cfg, full, values);
    const out = planetProduction(cfg, full);
    expect(r.units).toEqual(out);
    expect(r.dividend).toBe(exportDividend(cfg, out, out));
    expect(r.storedValue).toBe(out.fuel * 20 + out.organics * 30 + out.equipment * 60);
    expect(r.total).toBe(r.dividend + r.storedValue);
  });
});

describe("projectStructurePayback", () => {
  it("factory on a full colony: constant delta, payback = cost / delta", () => {
    const p = projectStructurePayback(cfg, full, "factory", values, 6)!;
    const after = planetCycleIncome(cfg, { ...full, structures: { factory: 1 } }, values).total;
    const before = planetCycleIncome(cfg, full, values).total;
    const delta = after - before;
    expect(p.kind).toBe("income");
    expect(p.cost).toBe(7_500);
    expect(p.deltaCreditsPerDay).toBe(delta * 6);
    expect(p.paybackDays).toBeCloseTo(Math.ceil(7_500 / delta) / 6, 6);
    expect(p.note).toMatch(/pays back in ~/);
  });

  it("habitat: counts the days its new homes take to fill", () => {
    const p = projectStructurePayback(cfg, full, "habitat", values, 6)!;
    expect(p.kind).toBe("income");
    expect(p.fillDays).toBeGreaterThan(0);
    expect(p.paybackDays).not.toBeNull();
    // Full effect = production at the new cap vs the old cap, both filled.
    const cap = populationCapFor(cfg, { habitat: 1 });
    const after = planetCycleIncome(cfg, { ...full, structures: { habitat: 1 }, population: cap, populationCap: cap }, values).total;
    const before = planetCycleIncome(cfg, full, values).total;
    expect(p.deltaCreditsPerDay).toBe((after - before) * 6);
    expect(p.paybackDays!).toBeGreaterThan(p.fillDays * 0.5);
    expect(p.note).toMatch(/once its homes fill/);
  });

  it("warehouse is capacity, shield/barracks are defence — no fake payback", () => {
    const w = projectStructurePayback(cfg, full, "warehouse", values, 6)!;
    expect(w.kind).toBe("capacity");
    expect(w.paybackDays).toBeNull();
    expect(w.extraStorage).toBe(cfg.warehouseCapPerLevel);
    expect(w.extraStorageDays).toBeGreaterThan(0);
    for (const s of ["shield", "barracks"]) {
      const d = projectStructurePayback(cfg, full, s, values, 6)!;
      expect(d.kind).toBe("defense");
      expect(d.paybackDays).toBeNull();
    }
  });

  it("says never when the payback is beyond the horizon", () => {
    const tiny = { fuel: 0, organics: 0, equipment: 0 };
    const stingy = { ...cfg, exportCreditsPerUnit: 1 };
    const p = projectStructurePayback(stingy, full, "citadel", tiny, 6)!;
    expect(p.paybackDays === null || p.paybackDays <= PAYBACK_HORIZON_DAYS).toBe(true);
    const deep = projectStructurePayback(stingy, { ...full, structures: { factory: 5, shield: 5, citadel: 4 } }, "citadel", tiny, 6)!;
    expect(deep.paybackDays).toBeNull();
    expect(deep.note).toMatch(/never/);
  });

  it("null at max level (the real cap — 8 with the #378 levels)", () => {
    expect(projectStructurePayback(cfg, { ...full, structures: { factory: structureLevelCap(cfg) } }, "factory", values, 6)).toBeNull();
  });
});

describe("projectTradingPostPayback", () => {
  it("sells no more than the planet makes", () => {
    const perCycle = { fuel: 10, organics: 5, equipment: 0 };
    const p = projectTradingPostPayback({
      toLevel: 2,
      cost: 50_000,
      unitsPerTickNow: 20,
      unitsPerTickAfter: 40,
      perCycle,
      unitPrices: values,
      cyclesPerDay: 6,
    });
    expect(p.deltaCreditsPerDay).toBe(0);
    expect(p.paybackDays).toBeNull();
  });
  it("prices the extra units at the sale price", () => {
    const perCycle = { fuel: 40, organics: 0, equipment: 0 };
    const p = projectTradingPostPayback({
      toLevel: 1,
      cost: 75_000,
      unitsPerTickNow: 0,
      unitsPerTickAfter: 20,
      perCycle,
      unitPrices: values,
      cyclesPerDay: 6,
    });
    expect(p.deltaCreditsPerDay).toBe(20 * 20 * 6);
    expect(p.paybackDays).toBeCloseTo(75_000 / 2_400, 6);
  });
});

describe("heldPortPnl (#362)", () => {
  it("levy/upkeep per day are the tick's books × ticks/day; a positive levy breaks even at 0 trades", () => {
    const p = heldPortPnl(DEFAULT_CAPTURE_CONFIG, { stockValue: 7_000_000, ticksPerDay: 6 });
    const tick = heldPortTickNet(DEFAULT_CAPTURE_CONFIG, 7_000_000);
    expect(p.perTick).toEqual(tick);
    expect(p.perDay.levy).toBe(tick.levy * 6);
    expect(p.perDay.upkeep).toBe(tick.upkeep * 6);
    expect(p.perDay.taxSkim).toBeNull();
    expect(p.breakEvenTradesPerDay).toBe(0);
  });
  it("a small port needs trades: gap / observed skim per trade, rounded up", () => {
    // 100k stock: levy 200, upkeep floor 500 → 300/tick short = 1,800/day.
    const p = heldPortPnl(DEFAULT_CAPTURE_CONFIG, {
      stockValue: 100_000,
      ticksPerDay: 6,
      observed: { taxSkim: 1_000, trades: 4, windowHours: 24 },
    });
    expect(p.perDay.levy - p.perDay.upkeep).toBe(-1_800);
    expect(p.skimPerTrade).toBe(250);
    expect(p.breakEvenTradesPerDay).toBe(Math.ceil(1_800 / 250));
    expect(p.perDay.net).toBe(-1_800 + 1_000);
  });
  it("#364 stake dividends come out of the levy before the holder's share (splitPortLevy)", () => {
    const p = heldPortPnl(DEFAULT_CAPTURE_CONFIG, { stockValue: 7_000_000, ticksPerDay: 6, stakeShares: [0.1, 0.05] });
    const tick = heldPortTickNet(DEFAULT_CAPTURE_CONFIG, 7_000_000);
    const split = splitPortLevy(tick.levy, [0.1, 0.05]);
    expect(p.perDay.holderLevy).toBe(split.holder * 6);
    expect(p.perDay.stakeDividends + p.perDay.holderLevy).toBe(p.perDay.levy);
    expect(p.perDay.net).toBe(split.holder * 6 - tick.upkeep * 6);
  });
  it("a gap with no trades to measure → null, not a made-up number", () => {
    const p = heldPortPnl(DEFAULT_CAPTURE_CONFIG, { stockValue: 100_000, ticksPerDay: 6, observed: { taxSkim: 0, trades: 0, windowHours: 24 } });
    expect(p.breakEvenTradesPerDay).toBeNull();
  });
  it("heldPortTaxSkim is the trade tx's floor(tax × taxSkim)", () => {
    expect(heldPortTaxSkim(DEFAULT_CAPTURE_CONFIG, 101)).toBe(Math.floor(101 * DEFAULT_CAPTURE_CONFIG.taxSkim));
    expect(heldPortTaxSkim(DEFAULT_CAPTURE_CONFIG, 0)).toBe(0);
  });
});
