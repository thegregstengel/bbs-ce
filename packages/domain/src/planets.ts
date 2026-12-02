/**
 * Planet economy — port of v1 `config/planetEconomy.ts` + structure tables
 * (2026-07-08 scout; the mechanics docs are stale — claim is 150k not 5k,
 * six structures not four). All values config (`planet_config`).
 */
import type { Region } from "./resources.js";
import { isLegendUnlockKey, legendGateBlock, type LegendUnlockKey } from "./legend.js";
import { levelForXp, type ProgressionConfig } from "./progression.js";

export interface PlanetConfig {
  claimCost: number;
  claimTurnCost: number;
  /** Alignment gates by territory (v1: fed ≥ +100, pirate ≤ −100). */
  claimAlignmentGate: number;
  /** Alignment reward for claiming in aligned territory (±250). */
  claimAlignmentReward: number;
  claimTruceHours: number;
  /** Fresh-claim starting state. */
  startPopulation: number;
  basePopulationCap: number;
  baseStorageCap: number;
  /** Per-4h-tick production bases. */
  baseRates: { fuel: number; organics: number; equipment: number };
  factoryBonusPerLevel: number;
  populationFloor: number;
  regionMultipliers: Partial<Record<Region, number>>;
  garrisonCap: number;
  citadelCapMultiplierBase: number;
  fightersPerBarracksLevel: number;
  citadelProductionBonusPerLevel: number;
  citadelDefenseBonusPerLevel: number;
  exportCreditsPerUnit: number;
  populationBaseGrowth: number;
  habitatGrowthBonusPerLevel: number;
  populationAttritionRate: number;
  warehouseCapPerLevel: number;
  habitatCapPerLevel: number;
  /**
   * Production multiplier added per `habitatCapPerLevel` colonists above the
   * base cap (#341). Optional: absent = DEFAULT_HABITAT_PRODUCTION_BONUS_PER_LEVEL.
   */
  habitatProductionBonusPerLevel?: number;
  /**
   * The classic structure ladder's top (5) — buildable with no captain gate
   * beyond the structure's own, AND the starbase prerequisite ("every
   * structure at this level"). Levels above it come from
   * `structureLevelGates` (#378); read the real build cap through
   * `structureLevelCap()` and the starbase bar through `starbaseStructureLevel()`.
   */
  structureMaxLevel: number;
  /**
   * #378 — structure levels ABOVE `structureMaxLevel`, keyed by the level
   * ("6", "7", "8"), each with its captain gate. OPTIONAL: live galaxies'
   * stored rows predate it and read DEFAULT_STRUCTURE_LEVEL_GATES (no paste).
   * A stored `{}` turns the extension off. Read through `structureLevelGates()`.
   */
  structureLevelGates?: Record<string, StructureLevelGate>;
  structureTurnCost: number;
  /** Cost = floor(base × mult^(level-1)). */
  structures: Record<string, { baseCost: number; multiplier: number }>;
  /** Citadel unlock gate: factory ≥ N and shield ≥ N. */
  citadelGateLevel: number;
  starbaseCost: number;
  /** Planet siege & capture (v1 planetAttackV1/captureV1 parameterized). */
  siege: PlanetSiegeConfig;
  /**
   * Planetary minelaying (§7). OPTIONAL and PARTIAL on purpose: live
   * galaxies predate the block, so never read it directly — go through
   * `planetDefenseConfig()`, which layers the shipped defaults underneath.
   */
  defense?: Partial<PlanetDefenseConfig>;
  /**
   * Trading-post auto-restock (gap #41). OPTIONAL and PARTIAL for the same
   * reason as `defense` — read it through `tradingPostRestockConfig()`.
   */
  tradingPost?: Partial<TradingPostRestockConfig>;
  /** Player-trade block — read it through `tradingPostShopConfig()`. */
  tradingPostShop?: Partial<TradingPostShopConfig>;
  /** Sale pass + till banking (W2) — read it through `tradingPostSalesConfig()`. */
  tradingPostSales?: Partial<TradingPostSalesConfig>;
  /**
   * Planet XP (progression `planets` source, 2026-09-22). OPTIONAL and
   * PARTIAL like `defense` — live galaxies predate it; read it through
   * `planetXpConfig()`.
   */
  xp?: Partial<PlanetXpConfig>;
  /**
   * Planet armory (#376) — barracks torpedo production + loading planet-made
   * ordnance onto a landed ship. OPTIONAL and PARTIAL like `defense`: live
   * galaxies predate it; read it through `planetArmoryConfig()`.
   */
  armory?: Partial<PlanetArmoryConfig>;
}

/**
 * One extended structure level's captain gate (#378). `minLevel` is a level
 * gate on the season curve (clamped to the cap, so a short-ladder galaxy
 * can still reach it); `legendUnlock` is a Legend gate from legend.ts's ONE
 * table. Both may be set; both must clear.
 */
export interface StructureLevelGate {
  minLevel?: number;
  legendUnlock?: LegendUnlockKey;
}

/** Structure level gates: level 6 at L80, level 7 at L100, level 8 at Legend 10. */
export const DEFAULT_STRUCTURE_LEVEL_GATES: Readonly<Record<string, StructureLevelGate>> = {
  "6": { minLevel: 80 },
  "7": { minLevel: 100 },
  "8": { minLevel: 100, legendUnlock: "structure.l8" },
};

/** THE read path for the gates block — absent reads the shipped defaults. */
export function structureLevelGates(config: Pick<PlanetConfig, "structureLevelGates">): Record<string, StructureLevelGate> {
  return config.structureLevelGates ?? { ...DEFAULT_STRUCTURE_LEVEL_GATES };
}

/**
 * The real build cap: `structureMaxLevel`, extended one level at a time for
 * every CONTIGUOUS gated level above it (a hole ends the ladder). Gates at or
 * below `structureMaxLevel` are ignored — never an error, so a galaxy that
 * already stores a higher classic cap keeps loading.
 */
export function structureLevelCap(config: Pick<PlanetConfig, "structureMaxLevel" | "structureLevelGates">): number {
  const gates = structureLevelGates(config);
  let cap = config.structureMaxLevel;
  while (gates[String(cap + 1)]) cap++;
  return cap;
}

/**
 * The starbase prerequisite — PINNED at the classic ladder's top (#378: "all
 * six structures at 5"), never the extended cap, so every starbase built
 * before levels 6–8 existed stays valid and the bar does not move under
 * anyone mid-season.
 */
export function starbaseStructureLevel(config: Pick<PlanetConfig, "structureMaxLevel">): number {
  return config.structureMaxLevel;
}

export interface StructureLevelBlock {
  level: number;
  code: "LEVEL_GATE" | "LEGEND_GATE";
  reason: string;
}

/**
 * Why a captain may not build a structure UP TO `targetLevel` (null = may).
 * Classic levels (<= structureMaxLevel) carry no gate here — the per-structure
 * progression gate and the citadel rule still apply where they always did.
 */
export function structureLevelBlock(
  config: Pick<PlanetConfig, "structureMaxLevel" | "structureLevelGates">,
  targetLevel: number,
  captain: { xp: number },
  progression: Pick<ProgressionConfig, "curve" | "paragonXpStep">
): StructureLevelBlock | null {
  if (targetLevel <= config.structureMaxLevel) return null;
  const gate = structureLevelGates(config)[String(targetLevel)];
  if (!gate) return null; // above the cap — the MAXED check owns that answer
  if (gate.minLevel !== undefined) {
    const cap = progression.curve.maxLevel;
    const need = cap === null ? gate.minLevel : Math.min(gate.minLevel, cap);
    const have = levelForXp(captain.xp, progression.curve);
    if (have < need) {
      return { level: targetLevel, code: "LEVEL_GATE", reason: `Structure level ${targetLevel} requires captain level ${need} (you are level ${have})` };
    }
  }
  if (gate.legendUnlock !== undefined) {
    const block = legendGateBlock(captain, gate.legendUnlock, progression);
    if (block) return { level: targetLevel, code: "LEGEND_GATE", reason: `Structure level ${targetLevel}: ${block.reason}` };
  }
  return null;
}

/** Shape check for the gates block (load path — rejects only unusable rows). */
function validateStructureLevelGates(c: PlanetConfig): string[] {
  const errors: string[] = [];
  const raw = c.structureLevelGates as unknown;
  if (raw === undefined) return errors;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return ["planet_config: structureLevelGates must be an object"];
  for (const [level, gate] of Object.entries(raw as Record<string, StructureLevelGate | null>)) {
    if (!/^[1-9][0-9]*$/.test(level)) errors.push(`planet_config: structureLevelGates key ${level} must be a positive integer level`);
    if (!gate || typeof gate !== "object") {
      errors.push(`planet_config: structureLevelGates.${level} must be an object`);
      continue;
    }
    if (gate.minLevel !== undefined && (!Number.isInteger(gate.minLevel) || gate.minLevel < 1)) {
      errors.push(`planet_config: structureLevelGates.${level}.minLevel must be an integer >= 1`);
    }
    if (gate.legendUnlock !== undefined && !isLegendUnlockKey(String(gate.legendUnlock))) {
      errors.push(`planet_config: structureLevelGates.${level}.legendUnlock must be a Legend unlock key`);
    }
  }
  return errors;
}

/**
 * Planet XP knobs (progression spec §3 `planets` row, ruling 2026-09-22).
 *
 * A structure build pays `floor(structureBaseXp × weight × levelReached)`
 * BEFORE the progression source weight and season multiplier (awardXp). The
 * per-structure weights track how much each structure costs relative to the
 * others, so the citadel — 25k × 2^(L−1) credits and the last thing a colony
 * builds — pays the most. With the defaults a level-1 warehouse pays 60 (a
 * mid-size trade) and a level-5 citadel pays 900 (≈ a fifth of the 4,500 XP
 * reference day, for a 400k-credit build); maxing all six structures on one
 * planet totals 8,100 XP. Every level pays once per planet: capture hands the
 * structures over intact, so there is nothing to re-farm.
 *
 * Capstones outside the classic six use the SAME formula (#585): `starbase`
 * (one-shot build, levelReached=1) and `trading_post` (build = L1, each
 * upgrade = the level reached). Defaults: starbase 1,500 raw XP; trading
 * post 120 / 240 / 360 across L1–L3.
 *
 * Colonize pays per Mining Worker deployed (300 credits each at the shop and
 * one-way — never cheaper per XP than trading).
 */
export interface PlanetXpConfig {
  structureBaseXp: number;
  /** Per-structure multiplier; a structure missing here weighs 1. */
  structureWeights: Record<string, number>;
  colonizeXpPerWorker: number;
}

export const DEFAULT_PLANET_XP_CONFIG: PlanetXpConfig = {
  structureBaseXp: 60,
  structureWeights: {
    warehouse: 1,
    habitat: 1,
    factory: 1.25,
    shield: 1.5,
    barracks: 1.25,
    citadel: 3,
    starbase: 25,
    trading_post: 2,
  },
  colonizeXpPerWorker: 1,
};

/** THE read path for the XP block — defaults layered under a partial/absent block. */
export function planetXpConfig(config: Pick<PlanetConfig, "xp">): PlanetXpConfig {
  const stored = config.xp ?? {};
  return {
    ...DEFAULT_PLANET_XP_CONFIG,
    ...stored,
    structureWeights: { ...DEFAULT_PLANET_XP_CONFIG.structureWeights, ...(stored.structureWeights ?? {}) },
  };
}

/** Raw (pre-weight) XP for building `structure` up to `levelReached`. */
export function structureBuildXp(config: Pick<PlanetConfig, "xp">, structure: string, levelReached: number): number {
  const xp = planetXpConfig(config);
  const weight = xp.structureWeights[structure] ?? 1;
  return Math.max(0, Math.floor(xp.structureBaseXp * weight * Math.max(0, levelReached)));
}

/** Raw (pre-weight) XP for deploying `workers` Mining Workers. */
export function colonizeXp(config: Pick<PlanetConfig, "xp">, workers: number): number {
  return Math.max(0, Math.floor(planetXpConfig(config).colonizeXpPerWorker * Math.max(0, workers)));
}

/**
 * Trading-post auto-restock — gap #41.
 *
 * v1 ran `runTradingPostRefill` on the cycle (`turnCycleMaintenanceV1`) and
 * moved commodities from the planet's storage into the post's sale stock. The
 * v2 port kept the sale pass (`runTradingPostSales`) and the MANUAL refill
 * mutation, but never ported the automatic half, so a post drains its stock
 * in a few ticks and then sits idle until the owner flies out and refills it
 * by hand — the "passive commerce" the feature is described as is anything
 * but.
 *
 * THIS IS NOT AN ECONOMY FAUCET, and it is worth being precise about why,
 * because the obvious reading is that it prints credits:
 *   - Restock MOVES units that `runPlanetProductionTick` already created
 *     into `planets.storage`. It mints nothing. The faucet is planet
 *     production, and its knobs are unchanged.
 *   - Credit output is capped by the SALE pass, not by this one:
 *     `TRADING_POST.unitsPerTickPerLevel × level` units clear per tick no
 *     matter how full the shelves are. So the credits-per-tick CEILING is
 *     exactly what it is today for an owner who refills diligently. What
 *     changes is that reaching that ceiling no longer costs a round trip —
 *     this closes a chore gap, not a balance gap.
 *   - `unitsPerLevelPerTick` still defaults to the sale rate rather than
 *     something larger: a post should never accumulate stock faster than it
 *     can sell it, or `stockCapPerLevel` would be doing all the work.
 * The honest cost is to the ROB target: a post that never idles carries a
 * fuller till on average. That is the intended tension (`robTradingPost`
 * takes half), and both knobs can dial it back per season.
 */
export interface TradingPostRestockConfig {
  /** Master switch — off restores the manual-only behaviour exactly. */
  enabled: boolean;
  /** Units drawn from planet storage per level per tick, summed over commodities. */
  unitsPerLevelPerTick: number;
  /** Per-commodity shelf ceiling per level; restock stops at it. */
  stockCapPerLevel: number;
}

export const DEFAULT_TRADING_POST_RESTOCK_CONFIG: TradingPostRestockConfig = {
  enabled: true,
  unitsPerLevelPerTick: 20,
  stockCapPerLevel: 200,
};

/**
 * THE read path for the restock block — a stored `planet_config` row written
 * before this feature has no `tradingPost` key, so no LIVE galaxy needs a
 * console paste to get auto-restock.
 */
export function tradingPostRestockConfig(config: Pick<PlanetConfig, "tradingPost">): TradingPostRestockConfig {
  return { ...DEFAULT_TRADING_POST_RESTOCK_CONFIG, ...(config.tradingPost ?? {}) };
}

/**
 * Player trade at a player-built post ("the shop").
 *
 * Until now a post was a passive earner: the tick sold its shelves to
 * invisible NPCs at `priceFactor × anchor` and nobody else could touch it.
 * Players may now buy from it directly, which is the point of building one
 * somewhere other captains pass.
 *
 * WHY A PLAYER SALE IS BETTER FOR THE ECONOMY THAN THE NPC ONE it replaces:
 * the NPC tick MINTS its proceeds out of nothing, while a player pays from
 * their own wallet into the till. Every unit a captain buys instead of an
 * NPC swaps minted currency for a transfer, so traffic here is deflationary
 * relative to the status quo, not inflationary.
 *
 * THE EXPLOIT THIS GUARDS, and why the guard is local rather than global.
 * A port pays a seller `anchor × (1 + swingMax) × sellFactor` — up to 1.152 ×
 * anchor when it is starving for that good (`portPriceModifiers.sell` can
 * never exceed 1, so that is a hard ceiling). A post selling below that is a
 * zero-risk credit printer IF the two sit in the same sector: buy, turn
 * around, sell, no travel and no turns.
 *
 * Hauling to a DISTANT scarce port is not that — it is the trade loop the
 * whole game is built on, it costs turns, and the volume is bounded by what
 * the owner's planet actually produced. So the floor is computed against the
 * best price a port IN THIS SECTOR currently pays, not against the global
 * anchor. With anchor 100 that lands the post at 92 while the co-located
 * port charges 100, and at 117 when that port has been drained and charges
 * 128 — an ~8% discount in every market state, and never a same-sector flip.
 */
export interface TradingPostShopConfig {
  /** Master switch — off restores passive-NPC-only behaviour exactly. */
  enabled: boolean;
  /**
   * Price vs the commodity anchor when NO port shares the sector, so no
   * same-sector flip exists. Matches the NPC rate: the shelf is worth the
   * same whoever buys it.
   */
  priceFactor: number;
  /**
   * Safety margin over the best local port sell price. Mirrors
   * `MIN_ROUND_TRIP_SPREAD` in the market — same job, same reason.
   */
  localFloorMargin: number;
  /*
   * NOTE: a per-buyer-per-cycle cap was designed and deliberately NOT
   * shipped. It needs purchase history (a table plus a windowing scheme),
   * and its job is anti-whale rather than anti-exploit — the shelf stock,
   * itself bounded by the owner's production, is what caps the economics.
   * Shipping the knob without the enforcement would have been decorative.
   */
}

export const DEFAULT_TRADING_POST_SHOP_CONFIG: TradingPostShopConfig = {
  enabled: true,
  priceFactor: 0.9,
  localFloorMargin: 0.02,
};

/** THE read path — an older `planet_config` row has no `tradingPostShop` key. */
export function tradingPostShopConfig(config: Pick<PlanetConfig, "tradingPostShop">): TradingPostShopConfig {
  return { ...DEFAULT_TRADING_POST_SHOP_CONFIG, ...(config.tradingPostShop ?? {}) };
}

/**
 * Trading-post SALE pass + till banking (W2 #355/#356).
 *
 * `localPortSales` (vertical integration is intended): a post whose planet
 * shares a sector with a live port sells its shelf to that port at the port's
 * live sell price (stock swing and pressure included), the same
 * `effectiveUnitPrices(...).sell` a captain gets at the counter (neutral
 * The units land in the port's stock and pressure, so a post dumping every
 * tick depresses its own price and that of every trader there — the
 * self-limit. A planet whose sector has NO port (or whose port does not trade
 * the good) keeps the old storefront path: the galaxy-wide market-floor price
 * (`tradingPostAnchor` × `TRADING_POST.priceFactor`), plus hauling. Off =
 * every post uses the floor price, exactly as before.
 *
 * `tillAutoBankPct` (#356): at each tick, after the sale pass, this share of
 * whatever sits in the till moves to the owner's BANK. The remainder stays in
 * the till — collectable in person, robbable at `robShare`. 0 = the old
 * fly-out-and-collect behaviour. A transfer, not a faucet: the credits were
 * minted (and ledgered as `trading_post_sales`) when the post sold.
 */
export interface TradingPostSalesConfig {
  localPortSales: boolean;
  /** Share of the till banked to the owner per tick, in [0, 1]. */
  tillAutoBankPct: number;
}

export const DEFAULT_TRADING_POST_SALES_CONFIG: TradingPostSalesConfig = {
  localPortSales: true,
  tillAutoBankPct: 0.5,
};

/** THE read path — stored `planet_config` rows predate the block (no paste needed). */
export function tradingPostSalesConfig(config: Pick<PlanetConfig, "tradingPostSales">): TradingPostSalesConfig {
  return { ...DEFAULT_TRADING_POST_SALES_CONFIG, ...(config.tradingPostSales ?? {}) };
}

/** Credits the tick moves from a till to the owner's bank (#356). */
export function tillAutoBankAmount(till: number, config: Pick<TradingPostSalesConfig, "tillAutoBankPct">): number {
  if (!(till > 0) || !(config.tillAutoBankPct > 0)) return 0;
  return Math.min(till, Math.floor(till * config.tillAutoBankPct));
}

/**
 * THE price one unit costs a visiting captain. Pure: the caller supplies the
 * local market facts, this decides.
 *
 * `bestLocalPortSellPrice` is the highest price any port in the SAME sector
 * would pay this player for one unit right now — already swung for stock and
 * through that player's own modifiers — or null when no port shares the
 * sector. Passing null when a port is in fact present is the one way to
 * reintroduce the flip, so the repo derives it rather than trusting a caller.
 */
export function tradingPostUnitPrice(input: {
  anchorBuy: number;
  bestLocalPortSellPrice: number | null;
  config: TradingPostShopConfig;
}): number {
  const { anchorBuy, bestLocalPortSellPrice, config } = input;
  const base = Math.floor(anchorBuy * config.priceFactor);
  const floor =
    bestLocalPortSellPrice === null ? 0 : Math.ceil(bestLocalPortSellPrice * (1 + config.localFloorMargin));
  return Math.max(1, base, floor);
}

/**
 * Planetary minelaying — planet-sector-defense spec §7 (ACCEPTED 2026-08-04;
 * the v1-style auto-engaging sector defense in §5 stays REJECTED).
 *
 * A barracks-equipped planet converts garrison fighters + credits into
 * ORDINARY catalog mines in its own sector. There is no new deployable kind
 * and no second entry-damage path — `applyEntryTriggers` remains the only
 * one, and the rows written are indistinguishable from ship-laid mines to
 * every reader (entry trigger, scan, ordnance.attack, decay).
 *
 * The conversion is deliberately ONE-WAY: fighters spent here leave the
 * siege garrison for good (garrisonWeight 0.8 in resolvePlanetSiege), so
 * fortifying the approaches measurably weakens the planet itself. That
 * tension is the feature — v1's version refunded everything, which is what
 * made it a free damage faucet.
 *
 * NOTE: the turn cost is NOT a knob here. `TURN_COSTS.planetLayMines` is the
 * one authority (spec §7.6.7) — a second copy would be a mirror.
 */
export interface PlanetDefenseConfig {
  /** Master switch — a season can turn the whole leg off. */
  layMinesEnabled: boolean;
  /** Garrison fighters burned per mine laid. */
  fightersPerMine: number;
  /** Credits burned per mine — stands in for the proximity_mine item a
   *  ship-laid mine consumes, so a planet-laid mine is never cheaper. */
  mineLayCreditCost: number;
  /** Structure prerequisite: barracks at or above this level. */
  minBarracksLevel: number;
  /** Anti-spam per call; the ordnance catalog's caps still bind overall. */
  maxMinesPerLay: number;
  /** Level gate (§7.3). Lives here rather than in `level_gates` so a live
   *  galaxy gates at 8 without a console paste — see planetDefenseConfig. */
  layLevelGate: number;
}

export const DEFAULT_PLANET_DEFENSE_CONFIG: PlanetDefenseConfig = {
  layMinesEnabled: true,
  fightersPerMine: 6,
  mineLayCreditCost: 150,
  minBarracksLevel: 1,
  maxMinesPerLay: 20,
  layLevelGate: 8,
};

/**
 * THE read path for the defense block. Stored `planet_config` rows written
 * before 2026-08-04 have no `defense` key at all, and a console paste may
 * carry only the knobs a season wanted to move — both resolve here.
 */
export function planetDefenseConfig(config: Pick<PlanetConfig, "defense">): PlanetDefenseConfig {
  return { ...DEFAULT_PLANET_DEFENSE_CONFIG, ...(config.defense ?? {}) };
}

/**
 * Planet armory (#376, plan §6.3 C7) — planets manufacture fighters AND
 * torpedoes, and a captain can load them onto a landed ship.
 *
 * Fighters: the barracks already builds `fightersPerBarracksLevel` per level
 * per tick INTO THE GARRISON, and the garrison stays the fighter armory —
 * there is no second fighter pile. Garrison fighters are the planet's siege
 * defence (garrisonWeight in resolvePlanetSiege), so a load may only draw the
 * fighters ABOVE a reserve of `garrisonReserveFraction × garrisonCap`: the
 * planet keeps a standing defence however often it is tapped, and the part
 * above the reserve is genuinely surplus production. (Withdrawing Security
 * Personnel into inventory is the older, separate path and is unchanged.)
 *
 * Torpedoes: new — `torpsPerBarracksLevel` per level per tick into
 * `planets.armory_torps`, capped at `torpCapPerBarracksLevel × barracks`.
 * The cap scales with the barracks (the factory IS the magazine) so a level-1
 * barracks cannot bank a dreadnought's worth and an idle planet stops
 * producing instead of growing without bound. Armory torps are NOT siege
 * defence: they are stock waiting to be loaded, and capture hands them over
 * with the rest of the row.
 *
 * NOTE: the turn cost is NOT a knob here — `TURN_COSTS.planetLoadArmory` is
 * the one authority (same rule as planetLayMines).
 */
export interface PlanetArmoryConfig {
  /** Torpedoes built per barracks level per 4h tick (0 = no torp production). */
  torpsPerBarracksLevel: number;
  /** Armory torp cap = barracks level × this. */
  torpCapPerBarracksLevel: number;
  /** Share of the garrison cap a load can never draw below (the standing defence). */
  garrisonReserveFraction: number;
  /** Structure prerequisite for loading: the armory is part of the barracks. */
  minBarracksLevel: number;
}

export const DEFAULT_PLANET_ARMORY_CONFIG: PlanetArmoryConfig = {
  torpsPerBarracksLevel: 1,
  torpCapPerBarracksLevel: 20, // L5 = 100: ~3 days of output, a big hull's full bay
  garrisonReserveFraction: 0.25,
  minBarracksLevel: 1,
};

/** THE read path for the armory block — defaults layered under a partial/absent block. */
export function planetArmoryConfig(config: Pick<PlanetConfig, "armory">): PlanetArmoryConfig {
  return { ...DEFAULT_PLANET_ARMORY_CONFIG, ...(config.armory ?? {}) };
}

/** The most torpedoes this planet's armory holds. */
export function armoryTorpCapFor(config: Pick<PlanetConfig, "armory">, structures: PlanetStructures): number {
  return Math.max(0, (structures.barracks ?? 0) * planetArmoryConfig(config).torpCapPerBarracksLevel);
}

/** Torpedoes one production tick adds (never past the cap, never negative). */
export function armoryTorpProduction(
  config: Pick<PlanetConfig, "armory">,
  structures: PlanetStructures,
  armoryTorps: number
): number {
  const perTick = (structures.barracks ?? 0) * planetArmoryConfig(config).torpsPerBarracksLevel;
  return Math.max(0, Math.min(perTick, armoryTorpCapFor(config, structures) - armoryTorps));
}

/** Garrison fighters a load can never draw below. */
export function armoryGarrisonReserve(config: Pick<PlanetConfig, "armory">, garrisonCap: number): number {
  return Math.floor(Math.max(0, garrisonCap) * planetArmoryConfig(config).garrisonReserveFraction);
}

export type ArmoryLoadBlocker = "NO_BARRACKS" | "BAD_QUANTITY" | "NOTHING_TO_LOAD" | "BAYS_FULL";

export interface ArmoryLoadPlan {
  fighters: number;
  torps: number;
  /** What the planet could hand over right now (before ship room). */
  available: { fighters: number; torps: number };
  reserve: number;
  errors: ArmoryLoadBlocker[];
}

/**
 * Pure armory-load planner. Requests CLAMP to what the planet can spare and
 * what the ship's bays hold (restock's rule: you get what actually loads);
 * a load that would move nothing is refused with the one honest reason.
 * Conservation: fighters leave the garrison and torps leave the armory 1:1
 * with what lands on the ship, and the garrison never drops below `reserve`.
 */
export function planArmoryLoad(
  state: {
    garrison: number;
    garrisonCap: number;
    armoryTorps: number;
    barracksLevel: number;
    shipRoom: { fighters: number; torps: number };
  },
  request: { fighters: number; torps: number },
  config: PlanetArmoryConfig
): ArmoryLoadPlan {
  const errors: ArmoryLoadBlocker[] = [];
  const reserve = Math.floor(Math.max(0, state.garrisonCap) * config.garrisonReserveFraction);
  const available = {
    fighters: Math.max(0, state.garrison - reserve),
    torps: Math.max(0, state.armoryTorps),
  };
  const valid = (n: number) => Number.isInteger(n) && n >= 0;
  if (!valid(request.fighters) || !valid(request.torps) || request.fighters + request.torps < 1) errors.push("BAD_QUANTITY");
  if (state.barracksLevel < config.minBarracksLevel) errors.push("NO_BARRACKS");
  const want = { fighters: valid(request.fighters) ? request.fighters : 0, torps: valid(request.torps) ? request.torps : 0 };
  const fighters = Math.min(want.fighters, available.fighters, Math.max(0, state.shipRoom.fighters));
  const torps = Math.min(want.torps, available.torps, Math.max(0, state.shipRoom.torps));
  if (errors.length === 0 && fighters + torps < 1) {
    const planetHas = (want.fighters > 0 && available.fighters > 0) || (want.torps > 0 && available.torps > 0);
    errors.push(planetHas ? "BAYS_FULL" : "NOTHING_TO_LOAD");
  }
  return { fighters: errors.length ? 0 : fighters, torps: errors.length ? 0 : torps, available, reserve, errors };
}

/**
 * Planet siege tuning — the v1 siegeCombat module + planetAttackV1 caller
 * (legacy functions/src/combat/siegeCombat.ts + planet/planetAttackV1.ts)
 * parameterized, hull-model-native (hull spec §3.3: defeat is heavy loss
 * with hull spill, NO disable). The citadel's multiplicative defense term
 * reuses the top-level `citadelDefenseBonusPerLevel` — one copy.
 */
export interface PlanetSiegeConfig {
  attackTurnCost: number;
  captureTurnCost: number;
  /** Siege power weights (v1): fighters ×0.8 (×aiBoost), shields ×1.2, torps ×2.0. */
  fighterWeight: number;
  shieldWeight: number;
  torpWeight: number;
  /** Effective-fighter multiplier from the combat_ai tech module. */
  combatAiBoost: number;
  /** Defender power = max(floor, garrison × weight × (1 + defenseBonus) + structural). */
  garrisonWeight: number;
  defenderPowerFloor: number;
  /** Win probability drizzle: ± this (v1: 0.02). */
  winProbJitter: number;
  /** MULTIPLICATIVE per-level defense bonus from the shield generator structure. */
  shieldDefenseBonusPerLevel: number;
  /** Garrison-INDEPENDENT flat defender power (v1 #977) so fortresses defend at low garrison. */
  structuralDefensePerShieldLevel: number;
  structuralDefensePerCitadelLevel: number;
  /** Attacker attrition on a WIN, scaled by (1 − winProb) (v1 parity). */
  winFighterAttritionRate: number;
  winShieldAttritionRate: number;
  /**
   * Defeat (v1's disable-and-wipe, hull-native): ALL fighters lost; damage
   * = max(shields, floor((shields + hull) × defeatLossRate)) through the
   * spill primitive — shields always strip to 0, the excess spills to hull
   * ×HULL_SPILL_MULTIPLIER, hull 0 destroys (escape pod flow).
   */
  defeatLossRate: number;
  /** Garrison survival fractions (v1: 0.5 on attacker win, 0.8 on attacker loss). */
  garrisonSurvivalOnWin: number;
  garrisonSurvivalOnLoss: number;
  /** Raid win loot: % of each stored commodity (holds-capped) + wallet skim. */
  lootStoragePct: number;
  lootWalletPct: number;
  lootWalletCap: number;
  /** Post-capture truce for the NEW owner (claim truce stays claimTruceHours). */
  captureTruceHours: number;
}

export const DEFAULT_PLANET_CONFIG: PlanetConfig = {
  claimCost: 150_000,
  claimTurnCost: 1,
  claimAlignmentGate: 100,
  claimAlignmentReward: 250,
  claimTruceHours: 12,
  startPopulation: 150, // #340 quick start: was 50 (fill to 500 in ~5 days, was ~10)
  basePopulationCap: 500,
  baseStorageCap: 2_000,
  baseRates: { fuel: 35, organics: 25, equipment: 13 },
  factoryBonusPerLevel: 0.15,
  populationFloor: 0.2,
  regionMultipliers: { outer: 1.1, outer_rim: 1.05 },
  garrisonCap: 500,
  citadelCapMultiplierBase: 2,
  fightersPerBarracksLevel: 4,
  citadelProductionBonusPerLevel: 0.15, // #357: was 0.1 (citadel 1–5 payback ~67d → ~45d)
  citadelDefenseBonusPerLevel: 0.1,
  exportCreditsPerUnit: 45, // #354: was 30 — now paid only on units that land in storage
  populationBaseGrowth: 15, // #340 quick start: was 10
  habitatGrowthBonusPerLevel: 0.1,
  populationAttritionRate: 0.01,
  warehouseCapPerLevel: 2_000,
  habitatCapPerLevel: 250,
  habitatProductionBonusPerLevel: 0.1,
  structureMaxLevel: 5,
  structureLevelGates: { ...DEFAULT_STRUCTURE_LEVEL_GATES },
  structureTurnCost: 1,
  structures: {
    warehouse: { baseCost: 5_000, multiplier: 1.8 },
    habitat: { baseCost: 6_000, multiplier: 1.8 },
    factory: { baseCost: 7_500, multiplier: 1.8 },
    shield: { baseCost: 10_000, multiplier: 2.0 },
    barracks: { baseCost: 7_500, multiplier: 1.9 },
    citadel: { baseCost: 25_000, multiplier: 2.0 },
  },
  citadelGateLevel: 3,
  starbaseCost: 1_500_000,
  siege: {
    attackTurnCost: 1,
    captureTurnCost: 1,
    fighterWeight: 0.8,
    shieldWeight: 1.2,
    torpWeight: 2.0,
    combatAiBoost: 1.2,
    garrisonWeight: 0.8,
    defenderPowerFloor: 10,
    winProbJitter: 0.02,
    shieldDefenseBonusPerLevel: 0.15,
    structuralDefensePerShieldLevel: 12,
    structuralDefensePerCitadelLevel: 25,
    winFighterAttritionRate: 0.3,
    winShieldAttritionRate: 0.2,
    defeatLossRate: 0.75,
    garrisonSurvivalOnWin: 0.5,
    garrisonSurvivalOnLoss: 0.8,
    lootStoragePct: 0.25,
    lootWalletPct: 0.1,
    lootWalletCap: 5_000,
    captureTruceHours: 24,
  },
  defense: { ...DEFAULT_PLANET_DEFENSE_CONFIG },
  tradingPost: { ...DEFAULT_TRADING_POST_RESTOCK_CONFIG },
  tradingPostShop: { ...DEFAULT_TRADING_POST_SHOP_CONFIG },
  tradingPostSales: { ...DEFAULT_TRADING_POST_SALES_CONFIG },
  armory: { ...DEFAULT_PLANET_ARMORY_CONFIG },
};

export function validatePlanetConfig(c: PlanetConfig): string[] {
  const errors: string[] = [];
  for (const key of ["warehouse", "habitat", "factory", "shield", "barracks", "citadel"]) {
    if (!c.structures[key]) errors.push(`planet_config: missing structure ${key}`);
  }
  if (c.structureMaxLevel < 1) errors.push("planet_config: bad structureMaxLevel");
  errors.push(...validateStructureLevelGates(c));
  if (c.populationFloor < 0 || c.populationFloor > 1) errors.push("planet_config: bad populationFloor");
  if (c.habitatProductionBonusPerLevel !== undefined && !(c.habitatProductionBonusPerLevel >= 0)) {
    errors.push("planet_config: habitatProductionBonusPerLevel must be >= 0");
  }
  const s = c.siege;
  if (!s) {
    errors.push("planet_config: missing siege block");
    return errors;
  }
  if (!Number.isInteger(s.attackTurnCost) || s.attackTurnCost < 0) errors.push("planet_config: siege.attackTurnCost must be a non-negative integer");
  if (!Number.isInteger(s.captureTurnCost) || s.captureTurnCost < 0) errors.push("planet_config: siege.captureTurnCost must be a non-negative integer");
  for (const key of ["fighterWeight", "shieldWeight", "torpWeight", "garrisonWeight"] as const) {
    if (!(s[key] > 0)) errors.push(`planet_config: siege.${key} must be > 0`);
  }
  if (!(s.combatAiBoost >= 1)) errors.push("planet_config: siege.combatAiBoost must be >= 1");
  if (!(s.defenderPowerFloor >= 0)) errors.push("planet_config: siege.defenderPowerFloor must be >= 0");
  if (s.winProbJitter < 0 || s.winProbJitter > 0.5) errors.push("planet_config: siege.winProbJitter must be in [0, 0.5]");
  for (const key of ["shieldDefenseBonusPerLevel", "structuralDefensePerShieldLevel", "structuralDefensePerCitadelLevel"] as const) {
    if (!(s[key] >= 0)) errors.push(`planet_config: siege.${key} must be >= 0`);
  }
  for (const key of ["winFighterAttritionRate", "winShieldAttritionRate", "lootStoragePct", "lootWalletPct"] as const) {
    if (s[key] < 0 || s[key] > 1) errors.push(`planet_config: siege.${key} must be in [0, 1]`);
  }
  if (!(s.defeatLossRate > 0) || s.defeatLossRate > 1) errors.push("planet_config: siege.defeatLossRate must be in (0, 1]");
  for (const key of ["garrisonSurvivalOnWin", "garrisonSurvivalOnLoss"] as const) {
    if (s[key] < 0 || s[key] >= 1) errors.push(`planet_config: siege.${key} must be in [0, 1)`);
  }
  if (!(s.lootWalletCap >= 0)) errors.push("planet_config: siege.lootWalletCap must be >= 0");
  if (!(s.captureTruceHours > 0)) errors.push("planet_config: siege.captureTruceHours must be > 0");
  if (!(c.claimTruceHours > 0)) errors.push("planet_config: claimTruceHours must be > 0");
  // Defense/minelaying (§7.3). Validated through the accessor, so a stored
  // config with no `defense` key validates its defaults and never blocks.
  const d = planetDefenseConfig(c);
  if (typeof d.layMinesEnabled !== "boolean") errors.push("planet_config: defense.layMinesEnabled must be a boolean");
  if (!Number.isInteger(d.fightersPerMine) || d.fightersPerMine < 1) {
    errors.push("planet_config: defense.fightersPerMine must be an integer >= 1");
  }
  if (!Number.isInteger(d.mineLayCreditCost) || d.mineLayCreditCost < 0) {
    errors.push("planet_config: defense.mineLayCreditCost must be a non-negative integer");
  }
  if (!Number.isInteger(d.maxMinesPerLay) || d.maxMinesPerLay < 1) {
    errors.push("planet_config: defense.maxMinesPerLay must be an integer >= 1");
  }
  if (!Number.isInteger(d.minBarracksLevel) || d.minBarracksLevel < 1 || d.minBarracksLevel > c.structureMaxLevel) {
    errors.push(`planet_config: defense.minBarracksLevel must be an integer in [1, ${c.structureMaxLevel}]`);
  }
  if (!Number.isInteger(d.layLevelGate) || d.layLevelGate < 1) {
    errors.push("planet_config: defense.layLevelGate must be an integer >= 1");
  }
  // Trading-post auto-restock (gap #41) — same accessor rule: an absent
  // block validates its defaults and never blocks a live galaxy.
  const tp = tradingPostRestockConfig(c);
  if (typeof tp.enabled !== "boolean") errors.push("planet_config: tradingPost.enabled must be a boolean");
  if (!Number.isInteger(tp.unitsPerLevelPerTick) || tp.unitsPerLevelPerTick < 0) {
    errors.push("planet_config: tradingPost.unitsPerLevelPerTick must be a non-negative integer");
  }
  if (!Number.isInteger(tp.stockCapPerLevel) || tp.stockCapPerLevel < 1) {
    errors.push("planet_config: tradingPost.stockCapPerLevel must be an integer >= 1");
  }

  const shop = tradingPostShopConfig(c);
  if (typeof shop.enabled !== "boolean") errors.push("planet_config: tradingPostShop.enabled must be a boolean");
  if (!(shop.priceFactor > 0) || !Number.isFinite(shop.priceFactor)) {
    errors.push("planet_config: tradingPostShop.priceFactor must be a positive number");
  }
  // A NEGATIVE margin would put the post BELOW what the co-located port pays
  // and re-open the same-sector flip this block exists to close.
  if (!(shop.localFloorMargin >= 0) || !Number.isFinite(shop.localFloorMargin)) {
    errors.push("planet_config: tradingPostShop.localFloorMargin must be a number >= 0");
  }

  const sales = tradingPostSalesConfig(c);
  if (typeof sales.localPortSales !== "boolean") errors.push("planet_config: tradingPostSales.localPortSales must be a boolean");
  if (!(sales.tillAutoBankPct >= 0 && sales.tillAutoBankPct <= 1)) {
    errors.push("planet_config: tradingPostSales.tillAutoBankPct must be a number in [0, 1]");
  }

  // Armory (#376) — accessor rule: an absent block validates its defaults.
  const ar = planetArmoryConfig(c);
  for (const key of ["torpsPerBarracksLevel", "torpCapPerBarracksLevel"] as const) {
    if (!Number.isInteger(ar[key]) || ar[key] < 0) errors.push(`planet_config: armory.${key} must be a non-negative integer`);
  }
  if (!(ar.garrisonReserveFraction >= 0 && ar.garrisonReserveFraction <= 1)) {
    errors.push("planet_config: armory.garrisonReserveFraction must be a number in [0, 1]");
  }
  if (!Number.isInteger(ar.minBarracksLevel) || ar.minBarracksLevel < 1 || ar.minBarracksLevel > c.structureMaxLevel) {
    errors.push(`planet_config: armory.minBarracksLevel must be an integer in [1, ${c.structureMaxLevel}]`);
  }

  // Planet XP (2026-09-22) — accessor rule again: absent validates defaults.
  const px = planetXpConfig(c);
  if (!(px.structureBaseXp >= 0) || !Number.isFinite(px.structureBaseXp)) {
    errors.push("planet_config: xp.structureBaseXp must be a number >= 0");
  }
  if (!(px.colonizeXpPerWorker >= 0) || !Number.isFinite(px.colonizeXpPerWorker)) {
    errors.push("planet_config: xp.colonizeXpPerWorker must be a number >= 0");
  }
  for (const [key, weight] of Object.entries(px.structureWeights)) {
    if (!(weight >= 0) || !Number.isFinite(weight)) errors.push(`planet_config: xp.structureWeights.${key} must be a number >= 0`);
  }

  return errors;
}

/** Why a minelay was refused — one code per honest client disabled-state. */
export type MineLayBlocker =
  | "DISABLED"
  | "NO_BARRACKS"
  | "BAD_QUANTITY"
  | "OVER_MAX_PER_LAY"
  | "INSUFFICIENT_GARRISON"
  | "INSUFFICIENT_CREDITS";

export interface MineLayPlan {
  mines: number;
  fightersSpent: number;
  credits: number;
  errors: MineLayBlocker[];
}

/**
 * Pure minelay planner (spec §7.5) — the arithmetic and the local gates, no
 * I/O. Sector/player ordnance caps and the corp/ownership gates are NOT here:
 * they need the deployables table and the corp graph, so the repo owns them.
 *
 * Garrison conservation (§7.6.1): `fightersSpent = mines × fightersPerMine`,
 * exactly, and a lay that would push the garrison below 0 never plans.
 */
export function planMineLay(
  state: { garrison: number; barracksLevel: number; spendableCredits: number },
  mines: number,
  config: PlanetDefenseConfig
): MineLayPlan {
  const errors: MineLayBlocker[] = [];
  if (!config.layMinesEnabled) errors.push("DISABLED");
  if (!Number.isInteger(mines) || mines < 1) errors.push("BAD_QUANTITY");
  else if (mines > config.maxMinesPerLay) errors.push("OVER_MAX_PER_LAY");
  if (state.barracksLevel < config.minBarracksLevel) errors.push("NO_BARRACKS");
  const planned = Number.isInteger(mines) && mines > 0 ? mines : 0;
  const fightersSpent = planned * config.fightersPerMine;
  const credits = planned * config.mineLayCreditCost;
  if (fightersSpent > state.garrison) errors.push("INSUFFICIENT_GARRISON");
  if (credits > state.spendableCredits) errors.push("INSUFFICIENT_CREDITS");
  return { mines: planned, fightersSpent, credits, errors };
}

/**
 * How many mines this planet could fund right now, ignoring the ordnance
 * caps (the repo folds those in). Powers the client's quantity picker so it
 * mirrors no constants.
 */
export function maxMinesLayable(
  state: { garrison: number; spendableCredits: number },
  config: PlanetDefenseConfig
): number {
  if (!config.layMinesEnabled) return 0;
  const byGarrison = Math.floor(Math.max(0, state.garrison) / config.fightersPerMine);
  const byCredits =
    config.mineLayCreditCost > 0 ? Math.floor(Math.max(0, state.spendableCredits) / config.mineLayCreditCost) : Number.MAX_SAFE_INTEGER;
  return Math.max(0, Math.min(byGarrison, byCredits, config.maxMinesPerLay));
}

export type PlanetStructures = Record<string, number>;

export function structureCost(config: PlanetConfig, structure: string, level: number): number {
  const row = config.structures[structure];
  if (!row) throw new RangeError(`unknown structure ${structure}`);
  return Math.floor(row.baseCost * Math.pow(row.multiplier, level - 1));
}

/**
 * Cumulative structure costs from `fromLevel` (exclusive) through `toLevel`
 * (inclusive). Used by multi-level jump (#587): one mutation may buy several
 * levels; the ladder quote and the charge must agree.
 */
export function structureCostsThrough(
  config: PlanetConfig,
  structure: string,
  fromLevel: number,
  toLevel: number
): { steps: Array<{ level: number; cost: number }>; totalCost: number } {
  if (!Number.isInteger(fromLevel) || !Number.isInteger(toLevel) || toLevel <= fromLevel) {
    return { steps: [], totalCost: 0 };
  }
  const steps: Array<{ level: number; cost: number }> = [];
  let totalCost = 0;
  for (let level = fromLevel + 1; level <= toLevel; level++) {
    const cost = structureCost(config, structure, level);
    steps.push({ level, cost });
    totalCost += cost;
  }
  return { steps, totalCost };
}

export function storageCapFor(config: PlanetConfig, structures: PlanetStructures): number {
  return config.baseStorageCap + (structures.warehouse ?? 0) * config.warehouseCapPerLevel;
}

export function populationCapFor(config: PlanetConfig, structures: PlanetStructures): number {
  return config.basePopulationCap + (structures.habitat ?? 0) * config.habitatCapPerLevel;
}

export function garrisonCapFor(config: PlanetConfig, structures: PlanetStructures): number {
  return Math.floor(config.garrisonCap * Math.pow(config.citadelCapMultiplierBase, structures.citadel ?? 0));
}

/**
 * Production bonus per habitat level's worth of colonists ABOVE the base
 * population cap (#341). Optional on PlanetConfig so stored live configs
 * that predate it read this default — no console paste needed.
 */
export const DEFAULT_HABITAT_PRODUCTION_BONUS_PER_LEVEL = 0.1;

/**
 * The population multiplier on production (#341). Depends on the ABSOLUTE
 * population, never on the cap, so building a habitat can never lower output:
 *  - up to `basePopulationCap` colonists: the v1 ramp, floor → 1.0;
 *  - every `habitatCapPerLevel` colonists beyond that (what one habitat level
 *    houses): +`habitatProductionBonusPerLevel`.
 * With defaults a full L0 planet is 1.0 (unchanged) and a full L5 planet
 * (1,750 colonists) is 1.5. v1 used pop/cap, which made a full L0 planet and
 * a full L5 planet produce the same and penalized every unfilled cap.
 */
export function populationProductionMultiplier(config: PlanetConfig, population: number): number {
  const base = Math.max(1, config.basePopulationCap);
  const pop = Math.max(0, population);
  const ramp = Math.min(pop, base) / base;
  const perLevel = Math.max(1, config.habitatCapPerLevel);
  const bonusPerLevel = config.habitatProductionBonusPerLevel ?? DEFAULT_HABITAT_PRODUCTION_BONUS_PER_LEVEL;
  const habitatBonus = (Math.max(0, pop - base) / perLevel) * bonusPerLevel;
  return config.populationFloor + ramp * (1 - config.populationFloor) + habitatBonus;
}

/**
 * v1 computePlanetProduction: base × factory × population × region × citadel.
 * `populationCap` is accepted for call-site compatibility; the population
 * multiplier no longer reads it (#341).
 */
export function planetProduction(
  config: PlanetConfig,
  input: { structures: PlanetStructures; population: number; populationCap: number; region: Region }
): { fuel: number; organics: number; equipment: number } {
  const factoryMult = 1 + config.factoryBonusPerLevel * (input.structures.factory ?? 0);
  const popMult = populationProductionMultiplier(config, Math.min(input.population, Math.max(input.populationCap, 0)));
  const regionMult = config.regionMultipliers[input.region] ?? 1.0;
  const citadelMult = 1 + config.citadelProductionBonusPerLevel * (input.structures.citadel ?? 0);
  const out = (base: number) => Math.floor(base * factoryMult * popMult * regionMult * citadelMult);
  return { fuel: out(config.baseRates.fuel), organics: out(config.baseRates.organics), equipment: out(config.baseRates.equipment) };
}

/**
 * Population growth per tick (#341): floor(10 × habitatMult × cap/baseCap −
 * floor(pop × 1%)), capped. Base growth scales with the cap, so the
 * equilibrium (2 × habitatMult × cap with defaults) always sits ABOVE the cap
 * and every habitat level fills — v1 settled at 1,000 × habitatMult, i.e. at
 * 1,400 / 1,500 under the L4 / L5 caps of 1,500 / 1,750. At habitat 0 the
 * formula is exactly v1's (cap/baseCap = 1).
 */
export function populationGrowth(
  config: PlanetConfig,
  population: number,
  populationCap: number,
  structures: PlanetStructures
): number {
  const growthMult = 1 + config.habitatGrowthBonusPerLevel * (structures.habitat ?? 0);
  const capScale = Math.max(1, populationCap / Math.max(1, config.basePopulationCap));
  const attrition = Math.floor(population * config.populationAttritionRate);
  const growth = Math.floor(config.populationBaseGrowth * growthMult * capScale - attrition);
  return Math.min(population + growth, populationCap);
}

export function exportCredits(config: PlanetConfig, output: { fuel: number; organics: number; equipment: number }): number {
  return Math.round((output.fuel + output.organics + output.equipment) * config.exportCreditsPerUnit);
}

/**
 * #354: the export dividend pays only on FRESH output that actually landed in
 * storage. `deposited` may include a legacy staged batch (pre-auto-collect
 * rows), so each commodity pays on min(fresh, deposited) — never more than
 * this cycle produced, never on units the full warehouse dropped. A full
 * planet therefore stops paying until it is hauled, posted or sold locally:
 * unattended planets self-limit with no cap.
 */
export function exportDividend(
  config: PlanetConfig,
  fresh: { fuel: number; organics: number; equipment: number },
  deposited: { fuel: number; organics: number; equipment: number }
): number {
  return exportCredits(config, {
    fuel: Math.max(0, Math.min(fresh.fuel, deposited.fuel)),
    organics: Math.max(0, Math.min(fresh.organics, deposited.organics)),
    equipment: Math.max(0, Math.min(fresh.equipment, deposited.equipment)),
  });
}

/** Storage volume: equipment counts double (the game-wide rule). */
export function storageUsed(storage: Record<string, number>): number {
  return (storage.fuel ?? 0) + (storage.organics ?? 0) + (storage.equipment ?? 0) * 2;
}

export type ProductionOutput = { fuel: number; organics: number; equipment: number };

/**
 * Auto-collect (ruling 2026-09-22): a production cycle lands DIRECTLY in
 * planet storage, capped by the storage cap. When the whole cycle does not
 * fit, every commodity scales by the same ratio (the old manual collect's
 * rule) and the remainder is DROPPED — reported, never banked anywhere.
 */
export function depositProduction(
  storage: Record<string, number>,
  storageCap: number,
  output: ProductionOutput
): { storage: Record<string, number>; deposited: ProductionOutput; dropped: ProductionOutput } {
  const next = { ...storage };
  const free = Math.max(0, storageCap - storageUsed(storage));
  const volume = storageUsed(output);
  const ratio = volume <= 0 ? 0 : volume > free ? free / volume : 1;
  const deposited: ProductionOutput = { fuel: 0, organics: 0, equipment: 0 };
  const dropped: ProductionOutput = { fuel: 0, organics: 0, equipment: 0 };
  for (const key of ["fuel", "organics", "equipment"] as const) {
    const units = Math.max(0, output[key] ?? 0);
    deposited[key] = Math.floor(units * ratio);
    dropped[key] = units - deposited[key];
    next[key] = (next[key] ?? 0) + deposited[key];
  }
  return { storage: next, deposited, dropped };
}

// ── Planet siege (walkthrough item 22) ──────────────────────────────────────

/**
 * MULTIPLICATIVE structure defense bonus (v1 planetAttackV1 #819):
 * (1 + 0.15×shieldLevel) × (1 + citadelDefenseBonusPerLevel×citadelLevel) − 1.
 * At 5/5 with defaults that is 1.75 × 1.5 − 1 = +162.5% — NOT the additive
 * 0.75 + 0.5 = +125%.
 */
export function planetDefenseBonus(config: PlanetConfig, structures: PlanetStructures): number {
  const shieldMult = 1 + config.siege.shieldDefenseBonusPerLevel * (structures.shield ?? 0);
  const citadelMult = 1 + config.citadelDefenseBonusPerLevel * (structures.citadel ?? 0);
  return shieldMult * citadelMult - 1;
}

/** Garrison-independent flat defense (v1 #977): 12×shield + 25×citadel at defaults. */
export function planetStructuralDefense(config: PlanetConfig, structures: PlanetStructures): number {
  return (
    (structures.shield ?? 0) * config.siege.structuralDefensePerShieldLevel +
    (structures.citadel ?? 0) * config.siege.structuralDefensePerCitadelLevel
  );
}

export interface PlanetSiegeAttacker {
  fighters: number;
  shields: number;
  torps: number;
  hull: number;
  hasCombatAi: boolean;
  /** Enforcer-line siege_bonus signature ability — attacker power ×(1+value). */
  siegeBonus?: number;
}

export interface PlanetSiegeResult {
  won: boolean;
  winProbability: number;
  garrisonBefore: number;
  garrisonAfter: number;
  /**
   * fighters = units lost; damage = shield-directed damage to run through
   * applyDamageWithHullSpill (hull spec §3.3). On a WIN the damage never
   * exceeds current shields (v1 attrition parity — cannot spill); on a
   * DEFEAT it is max(shields, floor((shields+hull) × defeatLossRate)) —
   * shields always strip, the excess spills to hull, hull 0 destroys.
   */
  attackerLosses: { fighters: number; damage: number };
}

/**
 * One planet raid (v1 resolveSiegeCombat + planetAttackV1, parameterized).
 * RNG call order is v1 parity: first draw = jitter, second = win roll.
 */
export function resolvePlanetSiege(
  config: PlanetConfig,
  attacker: PlanetSiegeAttacker,
  defense: { garrison: number; structures: PlanetStructures },
  rng: () => number
): PlanetSiegeResult {
  const s = config.siege;
  const boostedFighters = Math.ceil(attacker.fighters * (attacker.hasCombatAi ? s.combatAiBoost : 1));
  const attackerPower =
    (boostedFighters * s.fighterWeight + attacker.shields * s.shieldWeight + attacker.torps * s.torpWeight) *
    (1 + (attacker.siegeBonus ?? 0));
  const defenderPower = Math.max(
    s.defenderPowerFloor,
    defense.garrison * s.garrisonWeight * (1 + planetDefenseBonus(config, defense.structures)) +
      planetStructuralDefense(config, defense.structures)
  );
  const jitter = (rng() * 2 - 1) * s.winProbJitter;
  const winProbability = Math.min(1, Math.max(0, attackerPower / (attackerPower + defenderPower) + jitter));
  const won = rng() < winProbability;

  if (won) {
    return {
      won,
      winProbability,
      garrisonBefore: defense.garrison,
      garrisonAfter: Math.floor(defense.garrison * s.garrisonSurvivalOnWin),
      attackerLosses: {
        fighters: Math.floor(attacker.fighters * (1 - winProbability) * s.winFighterAttritionRate),
        damage: Math.floor(attacker.shields * (1 - winProbability) * s.winShieldAttritionRate),
      },
    };
  }
  // Defeat: v1's disable-and-wipe becomes hull-model-native (hull spec §3.3) —
  // ALL fighters lost, shields always fully stripped, overflow spills to hull.
  return {
    won,
    winProbability,
    garrisonBefore: defense.garrison,
    garrisonAfter: Math.floor(defense.garrison * s.garrisonSurvivalOnLoss),
    attackerLosses: {
      fighters: attacker.fighters,
      damage: Math.max(attacker.shields, Math.floor((attacker.shields + attacker.hull) * s.defeatLossRate)),
    },
  };
}

/**
 * Raid loot: lootStoragePct of EACH stored commodity, capped by the
 * attacker's free hold volume — greedy in canonical commodity order
 * (v1 planetAttackV1 parity: fuel, then organics, then equipment at
 * 2 vol/unit; any exotic keys follow alphabetically at their volume).
 */
export function planetRaidLoot(
  config: PlanetConfig,
  storage: Record<string, number>,
  freeHolds: number,
  volumes: Record<string, number>,
  /** Raider-line raid_loot_bonus signature ability — loot pct ×(1+value), never past the stored total. */
  lootBonus = 0
): Record<string, number> {
  const canonical = ["fuel", "organics", "equipment"];
  const keys = [...canonical.filter((k) => (storage[k] ?? 0) > 0), ...Object.keys(storage).filter((k) => !canonical.includes(k) && (storage[k] ?? 0) > 0).sort()];
  const loot: Record<string, number> = {};
  let remaining = Math.max(0, Math.floor(freeHolds));
  for (const key of keys) {
    const vol = Math.max(1, volumes[key] ?? 1);
    const want = Math.min(storage[key] ?? 0, Math.floor((storage[key] ?? 0) * config.siege.lootStoragePct * (1 + lootBonus)));
    const take = Math.min(want, Math.floor(remaining / vol));
    if (take > 0) {
      loot[key] = take;
      remaining -= take * vol;
    }
  }
  return loot;
}

/** Raid wallet skim: lootWalletPct ×(1 + raid_loot_bonus) of the owner's WALLET, capped — never the bank. */
export function planetWalletSteal(config: PlanetConfig, ownerWalletCredits: number, lootBonus = 0): number {
  const wallet = Math.max(0, ownerWalletCredits);
  return Math.min(Math.floor(wallet * config.siege.lootWalletPct * (1 + lootBonus)), config.siege.lootWalletCap, wallet);
}
