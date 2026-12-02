/**
 * Trader NPC interactions — the roadside deal and the shakedown
 * (mercenaries & trader-interactions spec §4/§5).
 *
 * PURE: manifest rolls, price derivation, the yield-or-resist roll, robbery
 * loot and the config validator. Prices are DERIVED from the market catalog's
 * `standard` anchors and the contraband fence shelf price — there is no
 * price table in here (v1's fixed 20/30/50 mirror is deliberately dead).
 */
import { REGIONS, type Region } from "./resources.js";
import { contrabandBuyPrice, type ContrabandRow } from "./smuggling.js";

/** Per-tier manifest depth (§4.1) and robbery cargo band (§5.2), one row. */
export interface TraderTierRow {
  tier: number;
  /** Cap of units per commodity the trader carries. */
  manifestUnits: number;
  /** Robbery cargo take band, in units of one rolled commodity. */
  lootUnits: [number, number];
}

export interface TraderContrabandConfig {
  /** §4.2 region gradient — the deep carries product, the core does not. */
  carryChanceByRegion: Record<Region, number>;
  /** Premium over the fence's shelf price (contrabandBuyPrice × this). */
  priceMultiplier: number;
  unitsMin: number;
  unitsMax: number;
}

export interface TraderRobConfig {
  /** §5.1 yield chance = clamp(winProb − yieldOffset, yieldMin, yieldMax). */
  yieldOffset: number;
  yieldMin: number;
  yieldMax: number;
  /** §5.3 consequence ledger. */
  alignmentDelta: number;
  pirateStandingPerTier: number;
  guildStandingLoss: number;
  /** Robbing the shipping lanes makes you WANTED; the deep is lawless. */
  heatRegions: Region[];
  xpPerTier: number;
  /** §6: robbing a merchant prince doubles the heat increment. */
  namedHeatMultiplier: number;
}

export interface TraderInteractionsConfig {
  /** §4.1 anchors: what you pay / what you get, against the `standard` port. */
  buyMarkup: number;
  sellDiscount: number;
  tiers: TraderTierRow[];
  /** §4.1 per-player per-NPC transaction cap — a trader is a stop, not a port. */
  maxTransactionsPerNpc: number;
  /** §6 named merchant princes: manifest and loot scale by this. */
  namedMultiplier: number;
  contraband: TraderContrabandConfig;
  rob: TraderRobConfig;
}

export const DEFAULT_TRADER_INTERACTIONS_CONFIG: TraderInteractionsConfig = {
  buyMarkup: 1.35,
  sellDiscount: 0.65,
  tiers: [
    { tier: 1, manifestUnits: 20, lootUnits: [5, 15] },
    { tier: 2, manifestUnits: 60, lootUnits: [15, 40] },
    { tier: 3, manifestUnits: 150, lootUnits: [40, 100] },
  ],
  maxTransactionsPerNpc: 3,
  namedMultiplier: 5,
  contraband: {
    carryChanceByRegion: { fed_core: 0, fed_space: 0.05, inner: 0.1, middle: 0.2, outer: 0.3, outer_rim: 0.35 },
    priceMultiplier: 1.25,
    unitsMin: 3,
    unitsMax: 10,
  },
  rob: {
    yieldOffset: 0.15,
    yieldMin: 0.05,
    yieldMax: 0.9,
    alignmentDelta: -10,
    pirateStandingPerTier: 5,
    guildStandingLoss: 25,
    heatRegions: ["fed_core", "fed_space", "inner"],
    xpPerTier: 15,
    namedHeatMultiplier: 2,
  },
};

/** Tier row lookup — clamps to the nearest configured rung (T4/T5 named traders). */
export function traderTierOf(config: TraderInteractionsConfig, tier: number): TraderTierRow {
  const exact = config.tiers.find((t) => t.tier === tier);
  if (exact) return exact;
  const sorted = [...config.tiers].sort((a, b) => a.tier - b.tier);
  if (sorted.length === 0) return { tier, manifestUnits: 0, lootUnits: [0, 0] };
  return tier < sorted[0]!.tier ? sorted[0]! : sorted[sorted.length - 1]!;
}

/** §4.2 region gradient lookup (absent region = no contraband). */
export function traderCarryChance(config: TraderInteractionsConfig, region: Region): number {
  const chance = config.contraband.carryChanceByRegion[region];
  return typeof chance === "number" && chance > 0 ? Math.min(1, chance) : 0;
}

/** What the player PAYS per unit of honest goods (pre guild band). */
export function traderBuyUnitPrice(anchorBuy: number, config: TraderInteractionsConfig): number {
  return Math.max(1, Math.round(anchorBuy * config.buyMarkup));
}

/** What the trader PAYS per unit of honest goods (pre guild band). */
export function traderSellUnitPrice(anchorBuy: number, config: TraderInteractionsConfig): number {
  return Math.max(1, Math.round(anchorBuy * config.sellDiscount));
}

/** §4.2 off-market goods: the fence's shelf price plus the convenience premium. */
export function traderContrabandUnitPrice(catalogBuyPrice: number, config: TraderInteractionsConfig): number {
  return Math.max(1, Math.round(catalogBuyPrice * config.contraband.priceMultiplier));
}

export interface TraderManifestRow {
  key: string;
  name: string;
  contraband: boolean;
  /** Units the trader has on board. */
  units: number;
  /** Unit price the player pays (pre guild band). */
  buyUnitPrice: number;
  /** Unit price the trader pays; null = they will not buy it (contraband, §4.2). */
  sellUnitPrice: number | null;
}

export interface ManifestInput {
  config: TraderInteractionsConfig;
  /** `standard`-archetype anchorBuy per commodity — THE price source. */
  anchors: Record<string, { name: string; anchorBuy: number }>;
  contrabandRows: readonly ContrabandRow[];
  tier: number;
  region: Region;
  named: boolean;
  rng: () => number;
}

/**
 * §4.1/§4.2 manifest roll. Deterministic under the injected RNG: commodities
 * are visited in sorted key order so the same seed always produces the same
 * hold. Stock rolls half-to-full of the tier cap — a trader is never empty.
 */
export function rollTraderManifest(input: ManifestInput): TraderManifestRow[] {
  const { config, rng } = input;
  const tier = traderTierOf(config, input.tier);
  const depth = Math.max(1, Math.floor(tier.manifestUnits * (input.named ? config.namedMultiplier : 1)));
  const rows: TraderManifestRow[] = [];
  for (const key of Object.keys(input.anchors).sort()) {
    const anchor = input.anchors[key]!;
    const units = Math.max(1, Math.floor(depth * (0.5 + 0.5 * rng())));
    rows.push({
      key,
      name: anchor.name,
      contraband: false,
      units,
      buyUnitPrice: traderBuyUnitPrice(anchor.anchorBuy, config),
      sellUnitPrice: traderSellUnitPrice(anchor.anchorBuy, config),
    });
  }
  // Off-market lot: one row, region-graded chance, never sold BACK to a
  // trader (the fences keep the sell-side monopoly — smuggling spec §3).
  const carry = traderCarryChance(config, input.region);
  const contrabandRows = [...input.contrabandRows].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  if (carry > 0 && contrabandRows.length > 0 && rng() < carry) {
    const row = contrabandRows[Math.min(contrabandRows.length - 1, Math.floor(rng() * contrabandRows.length))]!;
    const span = Math.max(0, config.contraband.unitsMax - config.contraband.unitsMin);
    const base = config.contraband.unitsMin + Math.floor(rng() * (span + 1));
    rows.push({
      key: row.key,
      name: row.name,
      contraband: true,
      units: Math.max(1, Math.floor(base * (input.named ? config.namedMultiplier : 1))),
      // Shelf price off the same `standard` anchor the honest rows use, via
      // THE fence pricing function (ruling 2026-09-22) — a trader is always
      // dearer than a fence.
      buyUnitPrice: traderContrabandUnitPrice(contrabandBuyPrice(input.anchors[row.mapsTo]?.anchorBuy ?? 0, row), config),
      sellUnitPrice: null,
    });
  }
  return rows;
}

/**
 * §5.1 yield-or-resist. `winProb` MUST come from the resolver's preview —
 * there is no second combat formula in this module.
 */
export function robYieldChance(winProb: number, config: TraderInteractionsConfig): number {
  const { yieldOffset, yieldMin, yieldMax } = config.rob;
  return Math.max(yieldMin, Math.min(yieldMax, winProb - yieldOffset));
}

export interface RobCargoLoot {
  commodity: string;
  units: number;
}

/** §5.2 cargo take: tier-scaled units of ONE rolled commodity. */
export function rollRobCargo(
  config: TraderInteractionsConfig,
  tier: number,
  commodityKeys: readonly string[],
  rng: () => number,
  named = false
): RobCargoLoot | null {
  if (commodityKeys.length === 0) return null;
  const keys = [...commodityKeys].sort();
  const row = traderTierOf(config, tier);
  const [min, max] = row.lootUnits;
  const span = Math.max(0, max - min);
  const commodity = keys[Math.min(keys.length - 1, Math.floor(rng() * keys.length))]!;
  const units = Math.max(0, Math.floor((min + Math.floor(rng() * (span + 1))) * (named ? config.namedMultiplier : 1)));
  return units > 0 ? { commodity, units } : null;
}

/** §5.3: does a robbery HERE put you on the Federation's board? */
export function robberyDrawsHeat(config: TraderInteractionsConfig, region: Region): boolean {
  return config.rob.heatRegions.includes(region);
}

export interface RobConsequences {
  alignmentDelta: number;
  pirateStandingGain: number;
  guildStandingLoss: number;
  /** Increments to `stats.traderRobberies` — doubled for merchant princes (§6). */
  heatIncrement: number;
  xp: number;
}

/** §5.3 as one value — the caller writes it in ONE transaction. */
export function robConsequences(
  config: TraderInteractionsConfig,
  input: { tier: number; region: Region; named: boolean }
): RobConsequences {
  const tier = Math.max(1, input.tier);
  return {
    alignmentDelta: config.rob.alignmentDelta,
    pirateStandingGain: config.rob.pirateStandingPerTier * tier,
    guildStandingLoss: config.rob.guildStandingLoss,
    heatIncrement: robberyDrawsHeat(config, input.region)
      ? Math.max(1, Math.round(input.named ? config.rob.namedHeatMultiplier : 1))
      : 0,
    xp: config.rob.xpPerTier * tier,
  };
}

export function validateTraderInteractionsConfig(config: TraderInteractionsConfig): string[] {
  const errors: string[] = [];
  if (!(config.buyMarkup > 1)) errors.push("trader_interactions: buyMarkup must be > 1 (worse than any port)");
  if (!(config.sellDiscount > 0) || config.sellDiscount >= 1) {
    errors.push("trader_interactions: sellDiscount must be in (0, 1)");
  }
  if (!Array.isArray(config.tiers) || config.tiers.length === 0) {
    errors.push("trader_interactions: tiers must be a non-empty array");
  } else {
    for (const tier of config.tiers) {
      if (!Number.isInteger(tier.tier) || tier.tier < 1) errors.push(`trader_interactions: bad tier ${String(tier.tier)}`);
      if (!Number.isInteger(tier.manifestUnits) || tier.manifestUnits < 1) {
        errors.push(`trader_interactions T${tier.tier}: manifestUnits must be a positive integer`);
      }
      const [min, max] = tier.lootUnits ?? [];
      if (!Number.isInteger(min) || !Number.isInteger(max) || min! < 0 || max! < min!) {
        errors.push(`trader_interactions T${tier.tier}: lootUnits must be an integer [min, max] band`);
      }
    }
  }
  if (!Number.isInteger(config.maxTransactionsPerNpc) || config.maxTransactionsPerNpc < 1) {
    errors.push("trader_interactions: maxTransactionsPerNpc must be a positive integer");
  }
  if (!(config.namedMultiplier >= 1)) errors.push("trader_interactions: namedMultiplier must be >= 1");

  const canonical = new Set<string>(REGIONS);
  const table = config.contraband?.carryChanceByRegion ?? {};
  for (const key of Object.keys(table)) {
    if (!canonical.has(key)) errors.push(`trader_interactions contraband: unknown region key ${key}`); // the v1 killer
  }
  for (const region of canonical) {
    const chance = table[region as Region];
    if (typeof chance !== "number") errors.push(`trader_interactions contraband: missing region ${region}`);
    else if (chance < 0 || chance > 1) errors.push(`trader_interactions contraband: ${region} chance must be in [0,1]`);
  }
  if (!(config.contraband?.priceMultiplier > 0)) errors.push("trader_interactions contraband: priceMultiplier must be > 0");
  if (!Number.isInteger(config.contraband?.unitsMin) || config.contraband.unitsMin < 1) {
    errors.push("trader_interactions contraband: unitsMin must be a positive integer");
  }
  if (!Number.isInteger(config.contraband?.unitsMax) || config.contraband.unitsMax < config.contraband?.unitsMin) {
    errors.push("trader_interactions contraband: unitsMax must be an integer >= unitsMin");
  }

  const rob = config.rob;
  if (!rob) {
    errors.push("trader_interactions: rob block missing");
    return errors;
  }
  for (const key of ["yieldOffset", "yieldMin", "yieldMax"] as const) {
    const value = rob[key];
    if (typeof value !== "number" || value < 0 || value > 1) errors.push(`trader_interactions rob: ${key} must be in [0,1]`);
  }
  if (rob.yieldMin > rob.yieldMax) errors.push("trader_interactions rob: yieldMin must not exceed yieldMax");
  if (!(rob.alignmentDelta <= 0)) errors.push("trader_interactions rob: alignmentDelta must be <= 0 (piracy never pays alignment)");
  if (!(rob.pirateStandingPerTier >= 0)) errors.push("trader_interactions rob: pirateStandingPerTier must be >= 0");
  if (!(rob.guildStandingLoss >= 0)) errors.push("trader_interactions rob: guildStandingLoss must be >= 0");
  if (!(rob.xpPerTier >= 0)) errors.push("trader_interactions rob: xpPerTier must be >= 0");
  if (!(rob.namedHeatMultiplier >= 1)) errors.push("trader_interactions rob: namedHeatMultiplier must be >= 1");
  if (!Array.isArray(rob.heatRegions)) errors.push("trader_interactions rob: heatRegions must be an array");
  else for (const region of rob.heatRegions) if (!canonical.has(region)) errors.push(`trader_interactions rob: unknown region ${region}`);
  return errors;
}
