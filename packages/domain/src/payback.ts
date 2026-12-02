/**
 * Investment payback (#353 planets, #362 held ports) — "no investment
 * without its payback on screen".
 *
 * Every number here is what the ticks would pay, computed by CALLING the
 * ticks' own functions — planetProduction → exportDividend, populationGrowth,
 * populationCapFor, storageCapFor for planets; heldPortTickNet and
 * heldPortTaxSkim for ports — never a re-derived formula.
 */
import {
  exportDividend,
  planetProduction,
  populationCapFor,
  structureLevelCap,
  populationGrowth,
  storageCapFor,
  storageUsed,
  structureCost,
  type PlanetConfig,
  type PlanetStructures,
  type ProductionOutput,
} from "./planets.js";
import { heldPortTickNet, splitPortLevy, type CaptureConfig } from "./capture.js";
import type { Region } from "./resources.js";

/** Per-unit value of a planet commodity (callers pass the market floor — tradingPostAnchor). */
export type CommodityUnitValues = { fuel: number; organics: number; equipment: number };

export interface PlanetPaybackState {
  structures: PlanetStructures;
  population: number;
  populationCap: number;
  region: Region;
}

/** A projection that does not pay back inside this many days says "never". */
export const PAYBACK_HORIZON_DAYS = 365;

const fmtCr = (n: number) => Math.round(n).toLocaleString("en-US");
const fmtDays = (d: number) => (d < 10 ? d.toFixed(1) : String(Math.round(d)));

/**
 * One production cycle's worth, assuming the output LANDS in storage (the
 * owner keeps room): the export dividend the tick mints plus the landed units
 * valued at `unitValues` — the stored cargo is part of what a planet earns.
 */
export function planetCycleIncome(
  config: PlanetConfig,
  state: PlanetPaybackState,
  unitValues: CommodityUnitValues
): { units: ProductionOutput; dividend: number; storedValue: number; total: number } {
  const units = planetProduction(config, state);
  const dividend = exportDividend(config, units, units);
  const storedValue = Math.floor(
    units.fuel * unitValues.fuel + units.organics * unitValues.organics + units.equipment * unitValues.equipment
  );
  return { units, dividend, storedValue, total: dividend + storedValue };
}

export type StructurePaybackKind = "income" | "capacity" | "defense";

export interface StructurePayback {
  structure: string;
  /** The level this build reaches. */
  toLevel: number;
  cost: number;
  kind: StructurePaybackKind;
  /** Extra credits/day (export dividend + stored-cargo value) once the build has its full effect. */
  deltaCreditsPerDay: number;
  /** Of deltaCreditsPerDay, the minted export dividend. */
  deltaDividendPerDay: number;
  /** Extra units/day landing in storage once the build has its full effect. */
  deltaUnitsPerDay: number;
  /** Days until the extra income repays `cost`; null = never at current output. */
  paybackDays: number | null;
  /** Habitat: days for colonists to fill the new homes (0 otherwise). */
  fillDays: number;
  /** Warehouse: extra storage volume, and how many days of current output it holds. */
  extraStorage: number;
  extraStorageDays: number;
  /** The one sentence the build button shows. */
  note: string;
}

/**
 * #353: what building `structure` one level up adds, and how long until it
 * pays for itself. Simulates the planet cycle by cycle WITH and WITHOUT the
 * build using the tick's production and population-growth functions, so a
 * habitat counts the days its new homes take to fill and a factory on a
 * half-grown colony counts the colony growing. Null at max level / unknown.
 */
export function projectStructurePayback(
  config: PlanetConfig,
  state: PlanetPaybackState,
  structure: string,
  unitValues: CommodityUnitValues,
  cyclesPerDay: number
): StructurePayback | null {
  if (!config.structures[structure]) return null;
  const level = state.structures[structure] ?? 0;
  if (level >= structureLevelCap(config)) return null;
  const cost = structureCost(config, structure, level + 1);
  const before: PlanetStructures = { ...state.structures };
  const after: PlanetStructures = { ...state.structures, [structure]: level + 1 };
  const capBefore = state.populationCap;
  // A habitat build raises the cap exactly as the write path does.
  const capAfter = structure === "habitat" ? populationCapFor(config, after) : capBefore;

  const horizon = Math.ceil(PAYBACK_HORIZON_DAYS * cyclesPerDay);
  let popB = state.population;
  let popA = state.population;
  let cumulative = 0;
  let paybackCycles: number | null = null;
  let fillCycles = 0;
  let steady = { credits: 0, units: 0, dividend: 0 };
  for (let cycle = 1; cycle <= horizon; cycle++) {
    const a = planetCycleIncome(config, { structures: after, population: popA, populationCap: capAfter, region: state.region }, unitValues);
    const b = planetCycleIncome(config, { structures: before, population: popB, populationCap: capBefore, region: state.region }, unitValues);
    const delta = a.total - b.total;
    steady = {
      credits: delta,
      dividend: a.dividend - b.dividend,
      units: a.units.fuel + a.units.organics + a.units.equipment - (b.units.fuel + b.units.organics + b.units.equipment),
    };
    cumulative += delta;
    if (paybackCycles === null && cumulative >= cost) paybackCycles = cycle;
    const nextA = populationGrowth(config, popA, capAfter, after);
    const nextB = populationGrowth(config, popB, capBefore, before);
    const settled = nextA === popA && nextB === popB;
    if (nextA !== popA) fillCycles = cycle;
    popA = nextA;
    popB = nextB;
    if (settled) {
      // Steady state from here on: the rest is linear.
      if (paybackCycles === null && delta > 0) {
        const more = Math.ceil((cost - cumulative) / delta);
        if (cycle + more <= horizon) paybackCycles = cycle + more;
      }
      break;
    }
  }

  const perDay = (n: number) => Math.round(n * cyclesPerDay);
  const deltaCreditsPerDay = perDay(steady.credits);
  const deltaDividendPerDay = perDay(steady.dividend);
  const deltaUnitsPerDay = perDay(steady.units);
  const paybackDays = paybackCycles === null ? null : paybackCycles / cyclesPerDay;
  const fillDays = capAfter !== capBefore ? fillCycles / cyclesPerDay : 0;

  let extraStorage = 0;
  let extraStorageDays = 0;
  if (structure === "warehouse") {
    extraStorage = storageCapFor(config, after) - storageCapFor(config, before);
    const perCycleVolume = storageUsed(planetProduction(config, state));
    extraStorageDays = perCycleVolume > 0 ? extraStorage / perCycleVolume / cyclesPerDay : 0;
  }

  const kind: StructurePaybackKind = steady.credits > 0 ? "income" : structure === "warehouse" ? "capacity" : "defense";
  let note: string;
  if (kind === "income") {
    const when = paybackDays === null ? "never pays back at current output" : `pays back in ~${fmtDays(paybackDays)} days at current output`;
    const fill = fillDays > 0 ? ` once its homes fill (~${fmtDays(fillDays)} days)` : "";
    note = `+${fmtCr(deltaCreditsPerDay)} cr/day${fill} — ${when}`;
  } else if (kind === "capacity") {
    note = `+${fmtCr(extraStorage)} storage ≈ ${fmtDays(extraStorageDays)} more days of output kept — earns nothing by itself`;
  } else {
    note = "Defence only — adds no income";
  }
  return {
    structure,
    toLevel: level + 1,
    cost,
    kind,
    deltaCreditsPerDay,
    deltaDividendPerDay,
    deltaUnitsPerDay,
    paybackDays,
    fillDays,
    extraStorage,
    extraStorageDays,
    note,
  };
}

export interface TradingPostPayback {
  toLevel: number;
  cost: number;
  deltaUnitsPerDay: number;
  deltaCreditsPerDay: number;
  paybackDays: number | null;
  note: string;
}

/**
 * #353: a trading post build/upgrade. The post sells up to `unitsPerTick`
 * per tick of the planet's own output (never more than the planet makes) at
 * `unitPrices` — the sale pass's own per-unit price (jobs
 * tradingPostSaleUnitPrice), local port or storefront.
 */
export function projectTradingPostPayback(input: {
  toLevel: number;
  cost: number;
  unitsPerTickNow: number;
  unitsPerTickAfter: number;
  perCycle: ProductionOutput;
  unitPrices: CommodityUnitValues;
  cyclesPerDay: number;
}): TradingPostPayback {
  const made = input.perCycle.fuel + input.perCycle.organics + input.perCycle.equipment;
  const avgPrice =
    made > 0
      ? (input.perCycle.fuel * input.unitPrices.fuel +
          input.perCycle.organics * input.unitPrices.organics +
          input.perCycle.equipment * input.unitPrices.equipment) /
        made
      : 0;
  const sold = (n: number) => Math.min(Math.max(0, n), made);
  const deltaUnitsPerCycle = sold(input.unitsPerTickAfter) - sold(input.unitsPerTickNow);
  const deltaUnitsPerDay = Math.round(deltaUnitsPerCycle * input.cyclesPerDay);
  const deltaCreditsPerDay = Math.round(deltaUnitsPerCycle * avgPrice * input.cyclesPerDay);
  const raw = deltaCreditsPerDay > 0 ? input.cost / deltaCreditsPerDay : null;
  const paybackDays = raw !== null && raw <= PAYBACK_HORIZON_DAYS ? raw : null;
  const note =
    deltaCreditsPerDay <= 0
      ? "Sells nothing more at current output — the planet doesn't make enough to fill a bigger shelf"
      : `Sells ~${fmtCr(deltaUnitsPerDay)} more units/day ≈ +${fmtCr(deltaCreditsPerDay)} cr/day with no hauling — ${
          paybackDays === null ? "never pays back at current output" : `pays back in ~${fmtDays(paybackDays)} days`
        }`;
  return { toLevel: input.toLevel, cost: input.cost, deltaUnitsPerDay, deltaCreditsPerDay, paybackDays, note };
}

// ── Held-port P&L (#362) ────────────────────────────────────────────────────

export interface HeldPortPnl {
  /** Per 4h tick: heldPortTickNet — the upkeep tick's own books (gross levy, before stake dividends). */
  perTick: { levy: number; upkeep: number; net: number };
  ticksPerDay: number;
  perDay: {
    /** Gross levy (portLevyPerTick × ticks). */
    levy: number;
    /** #364: the lawful stakeholders' slices of the levy (splitPortLevy) — paid out before the holder. */
    stakeDividends: number;
    /** What the holder keeps of the levy: levy − stakeDividends. */
    holderLevy: number;
    upkeep: number;
    /** Tax skim actually paid to the holder over the window (null = not the viewer's to see). */
    taxSkim: number | null;
    /** holderLevy − upkeep (+ taxSkim when known). */
    net: number;
  };
  /** Trades at this port in the window (null = not the viewer's to see). */
  trades: number | null;
  /** Average skim one trade paid the holder in the window (null = no trades to measure). */
  skimPerTrade: number | null;
  /**
   * Trades/day whose skim covers the upkeep the levy doesn't: 0 when the levy
   * alone covers it; null when there is a gap but no trades to measure a
   * trade's skim by.
   */
  breakEvenTradesPerDay: number | null;
  /** Hours the window covers (24, or less when the hold is younger). */
  windowHours: number;
}

/**
 * #362: a held port's books per day. Levy and upkeep are heldPortTickNet ×
 * ticks/day, the levy split with lawful stakeholders by splitPortLevy (#364)
 * exactly as the upkeep tick pays it; the tax skim is what trades actually paid (each trade's skim is
 * heldPortTaxSkim(tax) — the trade tx's own function), summed by the caller
 * over `windowHours` and passed as `observed` (omit for a viewer who may
 * not see the holder's takings).
 */
export function heldPortPnl(
  config: CaptureConfig,
  input: {
    stockValue: number;
    ticksPerDay: number;
    /** #364: active stakeholders' levy shares (fractions), in payout order — the tick's splitPortLevy input. */
    stakeShares?: number[];
    observed?: { taxSkim: number; trades: number; windowHours: number };
  }
): HeldPortPnl {
  const perTick = heldPortTickNet(config, input.stockValue);
  const split = splitPortLevy(perTick.levy, input.stakeShares ?? []);
  const levy = perTick.levy * input.ticksPerDay;
  const holderLevy = split.holder * input.ticksPerDay;
  const stakeDividends = levy - holderLevy;
  const upkeep = perTick.upkeep * input.ticksPerDay;
  const obs = input.observed;
  const taxSkim = obs ? obs.taxSkim : null;
  const skimPerTrade = obs && obs.trades > 0 ? obs.taxSkim / obs.trades : null;
  const gap = upkeep - holderLevy;
  const breakEvenTradesPerDay = gap <= 0 ? 0 : skimPerTrade && skimPerTrade > 0 ? Math.ceil(gap / skimPerTrade) : null;
  return {
    perTick,
    ticksPerDay: input.ticksPerDay,
    perDay: { levy, stakeDividends, holderLevy, upkeep, taxSkim, net: holderLevy - upkeep + (taxSkim ?? 0) },
    trades: obs ? obs.trades : null,
    skimPerTrade: skimPerTrade === null ? null : Math.round(skimPerTrade),
    breakEvenTradesPerDay,
    windowHours: obs ? obs.windowHours : 0,
  };
}
