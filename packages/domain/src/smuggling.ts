/**
 * Smuggling — spec v1.0 (docs/specs/smuggling-spec--v1.0--2026-07-08.md).
 * Contraband catalog + detection formulas as config data; the §7.1
 * premium-per-hold invariant is VALIDATED at load so a tuning mistake that
 * kills the career cannot ship.
 */
import type { MarketCatalog } from "./market-catalog.js";
import type { Region } from "./resources.js";

export interface ContrabandRow {
  key: string;
  name: string;
  /** Market commodity whose price/volume this contraband rides on. */
  mapsTo: string;
  /**
   * Fence shelf price as a fraction of the mapped commodity's local honest
   * price. The flat `buyPrice` this replaced let a captain buy at 40 and sell
   * straight back to the same fence at ~324 (an 8x zero-risk loop). Optional
   * so older stored catalogs inherit the default via `contrabandBuyFactor`.
   */
  buyFactor?: number;
  /** DEPRECATED — ignored since 2026-09-22; tolerated so old stored rows parse. */
  buyPrice?: number;
  maxUnitsPerTxn: number;
  sellMultiplier: number;
  riskTier: "low" | "medium" | "high";
}

export interface ContrabandCatalog {
  rows: ContrabandRow[];
}

/** Spec §2 launch catalog. */
export const DEFAULT_CONTRABAND_CATALOG: ContrabandCatalog = {
  rows: [
    { key: "stolen_equipment", name: "Stolen Equipment", mapsTo: "equipment", buyFactor: 0.8, maxUnitsPerTxn: 50, sellMultiplier: 2.0, riskTier: "medium" },
    { key: "illicit_organics", name: "Illicit Organics", mapsTo: "organics", buyFactor: 0.8, maxUnitsPerTxn: 50, sellMultiplier: 2.0, riskTier: "low" },
    { key: "black_tech", name: "Black Tech", mapsTo: "equipment", buyFactor: 1.0, maxUnitsPerTxn: 30, sellMultiplier: 3.5, riskTier: "high" },
  ],
};

/** Fallback when neither the row nor the default catalog names a factor. */
export const DEFAULT_CONTRABAND_BUY_FACTOR = 0.8;

/**
 * One-tap Max for a black-market (or other txn-capped) buy (#587): the largest
 * legal quantity that fits credits, free holds, and the catalog txn cap.
 * Returns 0 when nothing can be bought (caller disables Max / Buy).
 */
export function blackMarketMaxBuyUnits(input: {
  credits: number;
  unitPrice: number;
  freeHolds: number;
  volumePerUnit: number;
  maxUnitsPerTxn: number;
}): number {
  const { credits, unitPrice, freeHolds, volumePerUnit, maxUnitsPerTxn } = input;
  if (
    !Number.isFinite(credits) ||
    !Number.isFinite(unitPrice) ||
    !Number.isFinite(freeHolds) ||
    !Number.isFinite(volumePerUnit) ||
    !Number.isFinite(maxUnitsPerTxn) ||
    unitPrice <= 0 ||
    volumePerUnit <= 0 ||
    maxUnitsPerTxn < 1
  ) {
    return 0;
  }
  const affordable = Math.floor(Math.max(0, credits) / unitPrice);
  const fitting = Math.floor(Math.max(0, freeHolds) / volumePerUnit);
  return Math.max(0, Math.min(Math.floor(maxUnitsPerTxn), affordable, fitting));
}

/**
 * THE buy-factor read path: the row's own knob, else the default catalog's
 * factor for the same key (so a live galaxy whose stored rows predate the
 * knob gets the ruled pricing with no console paste), else the fallback.
 */
export function contrabandBuyFactor(row: Pick<ContrabandRow, "key" | "buyFactor">): number {
  if (row.buyFactor !== undefined) return row.buyFactor;
  return DEFAULT_CONTRABAND_CATALOG.rows.find((r) => r.key === row.key)?.buyFactor ?? DEFAULT_CONTRABAND_BUY_FACTOR;
}

/**
 * Fence shelf price per unit (spec §2): the mapped commodity's local honest
 * price × the row's buy factor, never below 1 credit. Every consumer — the
 * buy write path, its quote, the §7.1 validator, NPC traders — prices off
 * this one function.
 */
export function contrabandBuyPrice(unitHonestPrice: number, row: Pick<ContrabandRow, "key" | "buyFactor">): number {
  return Math.max(1, Math.floor(unitHonestPrice * contrabandBuyFactor(row)));
}

export interface SmugglingRegionRow {
  heatBonus: number;
  saleDetection: number;
}

export interface SmugglingConfig {
  regions: Record<Region, SmugglingRegionRow>;
  fenceMultiplier: number;
  patrolScanBase: number;
  patrolScanFloor: number;
  goodsCloakReduction: number;
  stealthPlatingReduction: number;
  /** Pirate hulls hide contraband within this fraction of holds (conflict spec §5). */
  pirateHullCapacityPct: number;
  seizureFinePct: number;
  saleFinePct: number;
  saleFineMin: number;
  bribePct: number;
  bribeMin: number;
  bribeMax: number;
  scanCooldownMinutes: number;
  alignmentSaleDetected: number;
  alignmentScanCaught: number;
  alignmentBribe: number;
  /**
   * Alignment a CLEAN customs scan pays (the lawful ramp — running clean
   * through a Federation checkpoint is lawful behaviour and must register).
   * Optional so live galaxies inherit the default without a config paste;
   * the scan cooldown is the anti-farm.
   */
  alignmentCleanScan?: number;
  /** §7.1 benchmark: best honest credits-per-hold-volume a route earns. */
  honestMarginPerHoldBenchmark: number;
}

/**
 * Default alignment for passing a customs scan with clean holds. ONE number
 * for both scan paths — the automatic patrol scan (SmugglingConfig.
 * alignmentCleanScan, below) and the voluntary submit-to-scan
 * (DiplomacyConfig.alignCleanScan) share it.
 */
export const DEFAULT_CLEAN_SCAN_ALIGNMENT = 2;

/** Spec §3/§4/§5 defaults (signed 2026-07-08). */
export const DEFAULT_SMUGGLING_CONFIG: SmugglingConfig = {
  regions: {
    // #375: a convex gradient — deep-Fed runs are the jackpot (2.0x), the
    // frontier stays near par. Was 1.5/1.4/1.25/1.15/1.0/1.0.
    fed_core: { heatBonus: 2.0, saleDetection: 0.22 },
    fed_space: { heatBonus: 1.7, saleDetection: 0.18 },
    inner: { heatBonus: 1.4, saleDetection: 0.12 },
    middle: { heatBonus: 1.2, saleDetection: 0.08 },
    outer: { heatBonus: 1.05, saleDetection: 0.04 },
    outer_rim: { heatBonus: 1.0, saleDetection: 0.01 },
  },
  // A fence buys hot cargo back below what it sells it for: the same-shelf
  // round trip loses, so the fence is the safe dump and profit lives in risky
  // premium sales.
  fenceMultiplier: 0.7,
  patrolScanBase: 0.75,
  patrolScanFloor: 0.05,
  goodsCloakReduction: 0.5,
  stealthPlatingReduction: 0.3,
  pirateHullCapacityPct: 0.25,
  seizureFinePct: 0.1,
  saleFinePct: 0.5,
  saleFineMin: 500,
  bribePct: 0.25,
  bribeMin: 500,
  bribeMax: 25_000,
  scanCooldownMinutes: 30,
  alignmentSaleDetected: -25,
  alignmentScanCaught: -5,
  alignmentBribe: -2,
  alignmentCleanScan: DEFAULT_CLEAN_SCAN_ALIGNMENT,
  honestMarginPerHoldBenchmark: 8,
};

/** The clean-scan reward a galaxy gets when its stored config predates the knob. */
export function cleanScanAlignment(config: SmugglingConfig): number {
  return config.alignmentCleanScan ?? DEFAULT_CLEAN_SCAN_ALIGNMENT;
}

const REGIONS: Region[] = ["fed_core", "fed_space", "inner", "middle", "outer", "outer_rim"];

export function validateSmugglingConfig(config: SmugglingConfig): string[] {
  const errors: string[] = [];
  for (const region of REGIONS) {
    const row = config.regions[region];
    if (!row) errors.push(`smuggling: missing region ${region}`);
    else if (row.saleDetection < 0 || row.saleDetection > 1 || row.heatBonus < 1) {
      errors.push(`smuggling ${region}: bad detection/heat values`);
    }
  }
  if (config.patrolScanFloor >= config.patrolScanBase) errors.push("smuggling: scan floor must sit below base");
  if (config.bribeMin > config.bribeMax) errors.push("smuggling: bribe clamp inverted");
  if (config.alignmentCleanScan !== undefined) {
    const clean = config.alignmentCleanScan;
    if (!Number.isFinite(clean) || clean < 0 || clean > 25) {
      errors.push("smuggling: alignmentCleanScan must be a number in [0,25] — a clean scan never bleeds alignment");
    }
  }
  if (config.scanCooldownMinutes < 1) errors.push("smuggling: scanCooldownMinutes must be >= 1 (the cooldown IS the anti-farm)");
  return errors;
}

/**
 * §7.1 — THE career invariant: for every contraband row and region, the
 * risk-adjusted expected value per hold-volume of buy-at-fence → sell-here
 * must beat the honest benchmark. Detected sales lose the cargo AND pay the
 * fine; that's priced in.
 */
export function validateSmugglingEconomy(
  contraband: ContrabandCatalog,
  config: SmugglingConfig,
  market: MarketCatalog
): string[] {
  const errors: string[] = [];
  for (const row of contraband.rows) {
    const factor = contrabandBuyFactor(row);
    if (!Number.isFinite(factor) || factor <= 0 || factor > 5) {
      errors.push(`contraband ${row.key}: buyFactor must be a number in (0, 5]`);
      continue;
    }
    // Buying at a fence and selling straight back must LOSE (#343, tightened in
    // #436 once both envs' stored smuggling_config carried fence 0.7): a fence
    // that pays more than it charges is a zero-risk printer.
    if (config.fenceMultiplier / factor >= 1) {
      errors.push(`contraband ${row.key}: fence round trip pays ${(config.fenceMultiplier / factor).toFixed(2)}x — a fence must buy back below its shelf price (#343)`);
    }
    if (!Number.isInteger(row.maxUnitsPerTxn) || row.maxUnitsPerTxn < 1) {
      errors.push(`contraband ${row.key}: maxUnitsPerTxn must be a positive integer`);
      continue;
    }
    const commodity = market.commodities.find((c) => c.key === row.mapsTo);
    if (!commodity) {
      errors.push(`contraband ${row.key}: maps to unknown commodity ${row.mapsTo}`);
      continue;
    }
    // Anchors are per-archetype; benchmark against the best honest anchor
    // (anchorBuy — what a port pays the player before stock/pressure).
    const anchorSell = Math.max(
      ...market.archetypes.map((a) => a.commodities[row.mapsTo]?.anchorBuy ?? Number.NEGATIVE_INFINITY)
    );
    if (!Number.isFinite(anchorSell)) {
      errors.push(`contraband ${row.key}: no archetype trades ${row.mapsTo}`);
      continue;
    }
    for (const region of REGIONS) {
      const { heatBonus, saleDetection } = config.regions[region];
      const unitSell = anchorSell * row.sellMultiplier * heatBonus;
      const fine = Math.max(config.saleFineMin, unitSell * row.maxUnitsPerTxn * config.saleFinePct) / row.maxUnitsPerTxn;
      const buy = contrabandBuyPrice(anchorSell, row);
      const ev = (1 - saleDetection) * (unitSell - buy) - saleDetection * (buy + fine);
      const evPerHold = ev / commodity.volumePerUnit;
      if (evPerHold <= config.honestMarginPerHoldBenchmark) {
        errors.push(
          `contraband ${row.key} @ ${region}: EV/hold ${evPerHold.toFixed(1)} ≤ honest benchmark ${config.honestMarginPerHoldBenchmark} — the career must pay (§7.1)`
        );
      }
    }
  }
  return errors;
}

/**
 * THE per-key volume map for used-holds math: every market commodity at its
 * own volumePerUnit PLUS every contraband key at its mapsTo commodity's
 * volume — a stolen crate weighs what the honest crate weighs. Any capacity
 * calculation that reads ship_cargo must use this (a map built from market
 * commodities alone silently prices contraband lots at volume 1, so the ship
 * screen and the buy paths disagree about how full the holds are).
 */
export function commodityVolumes(market: MarketCatalog, contraband?: ContrabandCatalog): Record<string, number> {
  const volumes = Object.fromEntries(market.commodities.map((c) => [c.key, c.volumePerUnit]));
  for (const row of contraband?.rows ?? []) volumes[row.key] = volumes[row.mapsTo] ?? 1;
  return volumes;
}

/** Premium sale price per unit at a non-fence port (spec §3). */
export function contrabandSalePrice(unitSellPrice: number, row: ContrabandRow, config: SmugglingConfig, region: Region): number {
  return Math.floor(unitSellPrice * row.sellMultiplier * config.regions[region].heatBonus);
}

/** Flat fence price per unit (spec §3). */
export function fenceSalePrice(unitSellPrice: number, config: SmugglingConfig): number {
  return Math.floor(unitSellPrice * config.fenceMultiplier);
}

/**
 * Sale-time detection chance (spec §3) for a seller's hull. The regional
 * rate is NOT counterable by the §5 stack (cloak, plating, role, pirate-hull
 * allowance) — but the hidden_compartments signature ability scales it by
 * (1 − value): the goods customs can't find at the handshake either
 * (ruling 2026-09-29 — the Phantom Manifest's 60% cuts fed_core 22% → 8.8%).
 * THE one sale-detection read path: the quote and the sale both use it.
 */
export function saleDetectionChance(
  config: SmugglingConfig,
  region: Region,
  shipClass?: Pick<import("./ship-catalog.js").ShipClassRow, "specialAbility"> | null
): number {
  const base = config.regions[region]?.saleDetection ?? 0;
  const compartments =
    shipClass?.specialAbility?.type === "hidden_compartments" ? Math.min(1, Math.max(0, shipClass.specialAbility.value)) : 0;
  return base * (1 - compartments);
}

/** Sale-time detection roll (spec §3) at {@link saleDetectionChance}. */
export function saleDetected(
  rng: () => number,
  config: SmugglingConfig,
  region: Region,
  shipClass?: Pick<import("./ship-catalog.js").ShipClassRow, "specialAbility"> | null
): boolean {
  return rng() < saleDetectionChance(config, region, shipClass);
}

export function saleFine(totalSaleValue: number, wallet: number, config: SmugglingConfig): number {
  return Math.min(wallet, Math.max(config.saleFineMin, Math.round(totalSaleValue * config.saleFinePct)));
}

/**
 * Patrol scan chance after the counter stack (spec §4/§5). `roleReduction`
 * is the smuggler-branch perk (meta-social spec §6 — THE spec §5 role slot),
 * already capped by the roles config.
 */
export function patrolScanChance(
  config: SmugglingConfig,
  counters: { goodsCloak: boolean; stealthPlating: boolean },
  roleReduction = 0
): number {
  let chance = config.patrolScanBase - roleReduction;
  if (counters.goodsCloak) chance -= config.goodsCloakReduction;
  if (counters.stealthPlating) chance -= config.stealthPlatingReduction;
  return Math.max(config.patrolScanFloor, chance);
}

/** Ship roles forming the pirate line (conflict spec §5: smuggling→raider→corsair). */
export const PIRATE_LINE_ROLES = ["smuggling", "raider", "corsair"] as const;

/** Contraband volume a pirate-line hull hides entirely (conflict spec §5). */
export function pirateHullHiddenVolume(role: string, holds: number, config: SmugglingConfig): number {
  return (PIRATE_LINE_ROLES as readonly string[]).includes(role) ? Math.floor(holds * config.pirateHullCapacityPct) : 0;
}

/**
 * TOTAL contraband volume invisible to customs: the pirate-line hull
 * allowance (conflict spec §5) PLUS the smuggling line's hidden_compartments
 * signature ability (T3/T4) — additive, so a signature smuggler hides more
 * than the pirate-line baseline. THE one hidden-volume read path.
 */
export function hiddenContrabandVolume(
  shipClass: Pick<import("./ship-catalog.js").ShipClassRow, "role" | "specialAbility"> | null | undefined,
  holds: number,
  config: SmugglingConfig
): number {
  const base = pirateHullHiddenVolume(shipClass?.role ?? "", holds, config);
  const compartments =
    shipClass?.specialAbility?.type === "hidden_compartments" ? Math.floor(holds * shipClass.specialAbility.value) : 0;
  return base + compartments;
}

/**
 * Patrol seizure plan (spec §4, ruling 2026-09-22: OVERFLOW ONLY). Customs
 * seizes just the contraband volume above the hidden allowance — whatever
 * fits inside it stays aboard (golden test §7 #5). Deterministic order: the
 * highest street-value-per-volume lots go first (customs takes the most
 * incriminating goods), ties broken by commodity key. Units are whole, so the
 * last lot touched may seize slightly more volume than the overflow.
 *
 * Penalty basis: the fine and bribe price what the seized cargo cost the
 * smuggler (the lot's recorded `avgCost`). Lots with no recorded cost (loot,
 * reached contraband) fall back to `fallbackUnitCost`, the current fence
 * shelf price. `streetValue` keeps its name for the callers; it is that
 * cost basis.
 */
export function patrolSeizurePlan(
  lots: Array<{ commodity: string; units: number; avgCost?: number }>,
  volumes: Record<string, number>,
  catalog: ContrabandCatalog,
  hiddenVolume: number,
  fallbackUnitCost: (key: string) => number = () => 0
): { seized: Array<{ commodity: string; units: number }>; seizedUnits: number; streetValue: number } {
  const unitValue = (lot: { commodity: string; avgCost?: number }) => {
    if (!catalog.rows.some((r) => r.key === lot.commodity)) return 0;
    return lot.avgCost && lot.avgCost > 0 ? lot.avgCost : fallbackUnitCost(lot.commodity);
  };
  const vol = (key: string) => volumes[key] ?? 1;
  const total = lots.reduce((sum, lot) => sum + lot.units * vol(lot.commodity), 0);
  let overflow = total - hiddenVolume;
  const seized: Array<{ commodity: string; units: number }> = [];
  let seizedUnits = 0;
  let streetValue = 0;
  if (overflow <= 0) return { seized, seizedUnits, streetValue };
  const ordered = [...lots].sort(
    (a, b) =>
      unitValue(b) / vol(b.commodity) - unitValue(a) / vol(a.commodity) ||
      a.commodity.localeCompare(b.commodity)
  );
  for (const lot of ordered) {
    if (overflow <= 0) break;
    const units = Math.min(lot.units, Math.ceil(overflow / vol(lot.commodity)));
    if (units <= 0) continue;
    seized.push({ commodity: lot.commodity, units });
    seizedUnits += units;
    streetValue += units * unitValue(lot);
    overflow -= units * vol(lot.commodity);
  }
  return { seized, seizedUnits, streetValue };
}

export function bribeCost(streetValue: number, config: SmugglingConfig): number {
  return Math.min(config.bribeMax, Math.max(config.bribeMin, Math.round(streetValue * config.bribePct)));
}
