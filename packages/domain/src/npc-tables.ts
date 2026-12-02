/**
 * NPC encounter tables — conflict spec §6. All rates/templates/loot as config
 * (`npc_tables`), region-keyed against the CANONICAL enum: validation kills
 * v1's silent-default region-key mismatch class (spec §10.9).
 */
import { REGIONS, type Region } from "./resources.js";

export interface NpcTierTemplate {
  tier: number;
  classKey: string;
  name: string;
  fighters: [number, number];
  shields: [number, number];
  torps: [number, number];
}

export interface NpcTypeTable {
  /** Base per-move encounter rate (multiplied by region + galaxy knob). */
  baseRate: number;
  regionMultipliers: Record<Region, number>;
  /** Hard blocks by territory (v1: no pirates in federation space, no patrols in pirate space). */
  blockedTerritories: string[];
  maxPerSector: number;
  tiers: NpcTierTemplate[];
  loot: { creditsMin: number; creditsMax: number } | null;
}

/** Living-world lite: transient TTL/wander + traveling traders + named-NPC rumors. */
export interface NpcLifecycleConfig {
  /** Transient (non-named) NPCs older than this despawn in the galaxy tick (v1 parity: 2h). */
  ttlMinutes: number;
  /** Per-tick chance a surviving NPC moves to a linked adjacent sector. */
  wanderChance: number;
  /** Traveling traders: destination port picked this many hops away (inclusive band). */
  traderHopsMin: number;
  traderHopsMax: number;
  /** BFS exploration cap (sectors visited) — galaxies can be 50k sectors. */
  bfsMaxNodes: number;
  /** Default sighting-rumor chance when a named NPC moves (per-NPC behavior overrides). */
  rumorFrequency: number;
  /** Rumor location fuzz: report a sector within this many hops, never the exact one. */
  rumorFuzzHops: number;
}

export const DEFAULT_NPC_LIFECYCLE: NpcLifecycleConfig = {
  ttlMinutes: 120,
  wanderChance: 0.2,
  traderHopsMin: 3,
  traderHopsMax: 10,
  bfsMaxNodes: 5_000,
  rumorFrequency: 0.75,
  rumorFuzzHops: 2,
};

/**
 * Persistent NPC attrition (2026-08-04 balance ruling): damage an NPC takes
 * in a fight STICKS to its row, so a boss can be ground down over several
 * attempts instead of sitting at full strength forever. Spawn strength is
 * captured on the row the first time it is hurt; the lifecycle tick heals a
 * fraction of that baseline back per tick.
 */
export interface NpcAttritionConfig {
  /** Off = v2.0.7 behavior (NPC stats never written back). */
  persistent: boolean;
  /** Share of SPAWN strength regenerated per lifecycle tick (0 = never heals). */
  regenPerTick: number;
}

export const DEFAULT_NPC_ATTRITION: NpcAttritionConfig = {
  persistent: true,
  regenPerTick: 0.25, // 4 ticks (≈16h at the 4h world tick) back to full
};

/** Non-combat outs on a pending encounter (surrender / jettison knobs). */
export interface NpcEncounterOutsConfig {
  /** Fraction of cargo units a pirate takes on surrender (launch: 0.30). */
  surrenderCargoFraction: number;
  /** Empty holds: wallet fraction the pirate shakes down instead — never both. */
  surrenderWalletFraction: number;
  /** Hard cap (credits) on the empty-holds wallet take. */
  surrenderWalletCap: number;
  /** Fraction of cargo dumped as a jettison distraction (launch: 0.25). */
  jettisonCargoFraction: number;
}

export interface NpcTablesConfig {
  types: Record<string, NpcTypeTable>; // PIRATE | TRADER | PATROL
  /** Type priority when multiple could spawn (v1: pirate > patrol > trader). */
  priority: string[];
  /** Loot tier multipliers T1..T5 (v1 npcLoot). */
  lootTierMultipliers: number[];
  /** Aggression alignment thresholds (±). */
  aggressionThreshold: number;
  /** Warp interruption (v1 #908): cumulative journey cap. */
  warpInterruptJourneyCap: number;
  /** Pending (non-aggressive) encounters expire after this many minutes. */
  pendingTtlMinutes: number;
  /** The reference galaxy encounter rate the knob scales against (v1: 0.05). */
  referenceEncounterRate: number;
  /** OPTIONAL (live rows predate it): lifecycle knobs — read via npcLifecycleOf(). */
  lifecycle?: Partial<NpcLifecycleConfig>;
  /**
   * Surrender/jettison knobs. Optional so configs seeded before this block
   * landed keep validating — readers go through {@link encounterOutsOf}.
   */
  encounterOuts?: NpcEncounterOutsConfig;
  /** OPTIONAL (live rows predate it): attrition knobs — read via npcAttritionOf(). */
  attrition?: Partial<NpcAttritionConfig>;
}

/** One-path lifecycle accessor: stored partials merge over the shipped defaults. */
export function npcLifecycleOf(config: NpcTablesConfig): NpcLifecycleConfig {
  return { ...DEFAULT_NPC_LIFECYCLE, ...(config.lifecycle ?? {}) };
}

/** Same one-path treatment for the attrition block. */
export function npcAttritionOf(config: NpcTablesConfig): NpcAttritionConfig {
  return { ...DEFAULT_NPC_ATTRITION, ...(config.attrition ?? {}) };
}

const EVERY_REGION_ZERO = Object.fromEntries(REGIONS.map((r) => [r, 0])) as Record<Region, number>;

export const DEFAULT_NPC_TABLES: NpcTablesConfig = {
  types: {
    PIRATE: {
      baseRate: 0.03,
      regionMultipliers: { ...EVERY_REGION_ZERO, inner: 0.5, middle: 1.0, outer: 1.5, outer_rim: 2.0 },
      blockedTerritories: ["federation"],
      maxPerSector: 3,
      tiers: [
        { tier: 2, classKey: "raider_skiff", name: "Raider Skiff", fighters: [20, 50], shields: [15, 40], torps: [5, 15] },
        { tier: 3, classKey: "smuggler_corvette", name: "Smuggler Corvette", fighters: [50, 120], shields: [40, 100], torps: [10, 30] },
        { tier: 4, classKey: "marauder_cruiser", name: "Marauder Cruiser", fighters: [120, 250], shields: [100, 200], torps: [20, 50] },
        { tier: 5, classKey: "warlord_battleship", name: "Warlord Battleship", fighters: [250, 500], shields: [200, 400], torps: [40, 80] },
      ],
      loot: { creditsMin: 500, creditsMax: 2000 },
    },
    TRADER: {
      baseRate: 0.02,
      regionMultipliers: { ...EVERY_REGION_ZERO, fed_space: 0.5, inner: 1.0, middle: 1.2, outer: 0.8, outer_rim: 0.5 },
      blockedTerritories: [],
      maxPerSector: 2,
      tiers: [
        { tier: 1, classKey: "merchant_shuttle", name: "Merchant Shuttle", fighters: [5, 20], shields: [10, 30], torps: [0, 5] },
        { tier: 2, classKey: "cargo_hauler", name: "Cargo Hauler", fighters: [15, 40], shields: [25, 60], torps: [0, 10] },
        { tier: 3, classKey: "star_trader", name: "Star Trader", fighters: [30, 90], shields: [50, 110], torps: [5, 20] },
      ],
      loot: { creditsMin: 100, creditsMax: 500 },
    },
    PATROL: {
      baseRate: 0.015,
      regionMultipliers: { fed_core: 4.0, fed_space: 2.5, inner: 1.5, middle: 1.0, outer: 0.5, outer_rim: 0 },
      blockedTerritories: ["pirate"],
      maxPerSector: 2,
      tiers: [
        { tier: 2, classKey: "fed_patrol_cutter", name: "Federation Patrol Cutter", fighters: [40, 80], shields: [50, 100], torps: [10, 25] },
        { tier: 3, classKey: "federation_frigate", name: "Federation Frigate", fighters: [90, 160], shields: [120, 220], torps: [20, 45] },
        { tier: 4, classKey: "federation_cruiser", name: "Federation Cruiser", fighters: [160, 300], shields: [220, 400], torps: [35, 70] },
        { tier: 5, classKey: "star_defender", name: "Star Defender", fighters: [300, 550], shields: [350, 600], torps: [60, 100] },
      ],
      loot: null, // patrols drop nothing — killing them only buys you a bounty
    },
  },
  priority: ["PIRATE", "PATROL", "TRADER"],
  lootTierMultipliers: [0.75, 1.0, 1.25, 1.5, 1.75],
  aggressionThreshold: 300,
  warpInterruptJourneyCap: 0.3,
  pendingTtlMinutes: 10,
  referenceEncounterRate: 0.05,
  lifecycle: DEFAULT_NPC_LIFECYCLE,
  attrition: DEFAULT_NPC_ATTRITION,
  encounterOuts: {
    surrenderCargoFraction: 0.3,
    surrenderWalletFraction: 0.1,
    surrenderWalletCap: 5_000,
    jettisonCargoFraction: 0.25,
  },
};

/** One resolution path for the outs block: stored config wins, launch defaults backfill. */
export function encounterOutsOf(config: NpcTablesConfig): NpcEncounterOutsConfig {
  return config.encounterOuts ?? DEFAULT_NPC_TABLES.encounterOuts!;
}

export function validateNpcTables(config: NpcTablesConfig): string[] {
  const errors: string[] = [];
  const canonical = new Set<string>(REGIONS);
  for (const [type, table] of Object.entries(config.types)) {
    for (const key of Object.keys(table.regionMultipliers)) {
      if (!canonical.has(key)) errors.push(`npc_tables ${type}: unknown region key ${key}`); // the v1 killer
    }
    for (const region of canonical) {
      if (!(region in table.regionMultipliers)) errors.push(`npc_tables ${type}: missing region ${region}`);
    }
    if (table.tiers.length === 0) errors.push(`npc_tables ${type}: no tier templates`);
    if (table.baseRate < 0 || table.baseRate > 1) errors.push(`npc_tables ${type}: bad baseRate`);
  }
  for (const p of config.priority) if (!(p in config.types)) errors.push(`npc_tables: priority references unknown type ${p}`);
  if (config.lootTierMultipliers.length !== 5) errors.push("npc_tables: lootTierMultipliers must have 5 entries");
  if (config.lifecycle) {
    const l = npcLifecycleOf(config);
    if (l.ttlMinutes <= 0) errors.push("npc_tables lifecycle: ttlMinutes must be > 0");
    if (l.wanderChance < 0 || l.wanderChance > 1) errors.push("npc_tables lifecycle: wanderChance must be in [0,1]");
    if (l.rumorFrequency < 0 || l.rumorFrequency > 1) errors.push("npc_tables lifecycle: rumorFrequency must be in [0,1]");
    if (l.traderHopsMin < 1 || l.traderHopsMax < l.traderHopsMin) {
      errors.push("npc_tables lifecycle: traderHops band must satisfy 1 <= min <= max");
    }
    if (l.rumorFuzzHops < 0) errors.push("npc_tables lifecycle: rumorFuzzHops must be >= 0");
    if (l.bfsMaxNodes < 100) errors.push("npc_tables lifecycle: bfsMaxNodes must be >= 100");
  }
  if (config.attrition) {
    const a = npcAttritionOf(config);
    if (typeof a.persistent !== "boolean") errors.push("npc_tables attrition: persistent must be a boolean");
    if (!(a.regenPerTick >= 0) || a.regenPerTick > 1) errors.push("npc_tables attrition: regenPerTick must be in [0,1]");
  }
  if (config.encounterOuts) {
    const outs = config.encounterOuts;
    const fraction = (key: "surrenderCargoFraction" | "surrenderWalletFraction" | "jettisonCargoFraction") => {
      const v = outs[key];
      if (typeof v !== "number" || v < 0 || v > 1) errors.push(`npc_tables encounterOuts: ${key} must be in [0, 1]`);
    };
    fraction("surrenderCargoFraction");
    fraction("surrenderWalletFraction");
    fraction("jettisonCargoFraction");
    if (typeof outs.surrenderWalletCap !== "number" || outs.surrenderWalletCap < 0) {
      errors.push("npc_tables encounterOuts: surrenderWalletCap must be >= 0");
    }
  }
  return errors;
}

export interface EncounterRoll {
  npcType: string;
  template: NpcTierTemplate;
  stats: { fighters: number; shields: number; torps: number };
}

/**
 * One move's encounter roll (v1 rollNPCEncounter): per-type rate = base ×
 * region multiplier × (galaxyRate / reference), first hit in priority order
 * wins, one NPC max. Density caps checked by the caller (needs the DB).
 */
function rollTemplate(table: NpcTypeTable, npcType: string, rng: () => number): EncounterRoll {
  const template = table.tiers[Math.floor(rng() * table.tiers.length)]!;
  const roll = (range: [number, number]) => range[0] + Math.floor(rng() * (range[1] - range[0] + 1));
  return {
    npcType,
    template,
    stats: { fighters: roll(template.fighters), shields: roll(template.shields), torps: roll(template.torps) },
  };
}

export function rollEncounter(
  config: NpcTablesConfig,
  sector: { region: Region; territory: string },
  galaxyEncounterRate: number,
  sectorCounts: Record<string, number>,
  rng: () => number
): EncounterRoll | null {
  for (const type of config.priority) {
    const table = config.types[type];
    if (!table) continue;
    if (table.blockedTerritories.includes(sector.territory)) continue;
    if ((sectorCounts[type] ?? 0) >= table.maxPerSector) continue;
    const rate = table.baseRate * (table.regionMultipliers[sector.region] ?? 0) * (galaxyEncounterRate / config.referenceEncounterRate);
    if (rate <= 0 || rng() >= rate) continue;

    return rollTemplate(table, type, rng);
  }
  return null;
}

/**
 * Warp-interruption spawn: something DID stop you, so the rate gate is
 * skipped. Territory blocks and zeroed regions still apply (no pirates in
 * Fed space). Density caps do NOT — an interrupt contact must materialize
 * even in a crowded sector (`ignoreDensity`). Callers that wave through
 * patrols should pass `excludeTypes: ["PATROL"]` so we never spawn-then-
 * delete. Aggression is the caller's job.
 */
export type ForcedEncounterOpts = {
  /** Warp interrupt: bypass per-sector density caps so the contact appears. */
  ignoreDensity?: boolean;
  /** Types that cannot appear (e.g. PATROL when the player waves through). */
  excludeTypes?: ReadonlyArray<string>;
};

export function rollForcedEncounter(
  config: NpcTablesConfig,
  sector: { region: Region; territory: string },
  sectorCounts: Record<string, number>,
  rng: () => number,
  opts: ForcedEncounterOpts = {}
): EncounterRoll | null {
  for (const type of config.priority) {
    if (opts.excludeTypes?.includes(type)) continue;
    const table = config.types[type];
    if (!table) continue;
    if (table.blockedTerritories.includes(sector.territory)) continue;
    if (!opts.ignoreDensity && (sectorCounts[type] ?? 0) >= table.maxPerSector) continue;
    if (table.baseRate * (table.regionMultipliers[sector.region] ?? 0) <= 0) continue; // never spawns here

    return rollTemplate(table, type, rng);
  }
  return null;
}

/**
 * True when a warp-interrupt contact can exist in this sector (caller still
 * excludes safe zones). Density is ignored — same as the interrupt spawn.
 */
export function canForceWarpInterruptEncounter(
  config: NpcTablesConfig,
  sector: { region: Region; territory: string },
  opts: Pick<ForcedEncounterOpts, "excludeTypes"> = {}
): boolean {
  return (
    rollForcedEncounter(config, sector, {}, () => 0, {
      ignoreDensity: true,
      ...(opts.excludeTypes ? { excludeTypes: opts.excludeTypes } : {}),
    }) !== null
  );
}

/**
 * Proportional cargo take across lots (surrender/jettison): integer units,
 * largest-remainder rounding so the total taken is round(total × fraction),
 * deterministic (ties break toward earlier lots), never exceeds a lot.
 */
export function proportionalCargoTake(lots: ReadonlyArray<{ units: number }>, fraction: number): number[] {
  const total = lots.reduce((sum, lot) => sum + lot.units, 0);
  const target = Math.min(total, Math.round(total * fraction));
  const take = lots.map((lot) => Math.floor(lot.units * fraction));
  let remaining = target - take.reduce((a, b) => a + b, 0);
  const byRemainder = lots
    .map((lot, i) => ({ i, frac: lot.units * fraction - Math.floor(lot.units * fraction) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of byRemainder) {
    if (remaining <= 0) break;
    if (take[i]! < lots[i]!.units) {
      take[i]! += 1;
      remaining -= 1;
    }
  }
  return take;
}

/**
 * Pirate surrender: 30% of cargo units when holds have ANYTHING in them
 * (contraband included); only when holds are EMPTY, a capped wallet shake
 * instead — never both.
 */
export function surrenderTake(
  lots: ReadonlyArray<{ units: number }>,
  credits: number,
  outs: NpcEncounterOutsConfig
): { cargoTake: number[]; creditsTake: number } {
  const total = lots.reduce((sum, lot) => sum + lot.units, 0);
  if (total > 0) return { cargoTake: proportionalCargoTake(lots, outs.surrenderCargoFraction), creditsTake: 0 };
  return {
    cargoTake: lots.map(() => 0),
    creditsTake: Math.min(outs.surrenderWalletCap, Math.floor(Math.max(0, credits) * outs.surrenderWalletFraction)),
  };
}

/**
 * Aggression (v1 spawnNPC): patrols never ambush; traders never ambush (grudges
 * arrive later); pirates ambush fed-aligned players always-ish and neutrals
 * sometimes, scaled by territory.
 */
export function rollAggression(
  config: NpcTablesConfig,
  npcType: string,
  player: { alignment: number },
  territory: string,
  rng: () => number
): boolean {
  if (npcType !== "PIRATE") return false;
  if (player.alignment <= -config.aggressionThreshold) return false; // fellow travellers
  const hostileChance =
    player.alignment >= config.aggressionThreshold
      ? territory === "pirate" ? 1.0 : 0.66
      : territory === "pirate" ? 0.66 : 0.33;
  return rng() < hostileChance;
}

/** v1 #908 warp interruption: per-hop rate bounded so a whole journey caps at `journeyCap`. */
export function warpInterruptPerHopRate(config: NpcTablesConfig, baseRate: number, totalHops: number): number {
  if (totalHops <= 0) return 0;
  const capPerHop = 1 - Math.pow(1 - config.warpInterruptJourneyCap, 1 / totalHops);
  return Math.min(baseRate, capPerHop);
}

/** Patrol jettison: ALL contraband units go out the airlock, nothing else. */
export function contrabandOnlyTake(lots: ReadonlyArray<{ units: number; contraband: boolean }>): number[] {
  return lots.map((lot) => (lot.contraband ? lot.units : 0));
}

/** NPC loot credits (v1 npcLoot): range roll × tier multiplier. */
export function npcLootCredits(config: NpcTablesConfig, npcType: string, tier: number, rng: () => number): number {
  const table = config.types[npcType];
  if (!table?.loot) return 0;
  const base = table.loot.creditsMin + rng() * (table.loot.creditsMax - table.loot.creditsMin);
  const mult = config.lootTierMultipliers[Math.min(Math.max(tier, 1), 5) - 1]!;
  return Math.floor(base * mult);
}

/**
 * NPC encounter telemetry vocabulary (#333 / #413). Before this, only an
 * outright ambush left a record (the `NpcAmbush` outbox event, which feed
 * retention prunes at 30 days); a two-phase PENDING contact — the hail, then
 * fight / bribe / surrender / … — left nothing, so the per-player hit rate
 * could only be measured as a floor.
 *
 * Two kinds of fact, both counted per player per UTC day in
 * `npc_encounter_daily`:
 * - CONTACTS — `ambush` (aggressive, resolved on the spot) and `hail` (a
 *   pending contact was filed). Every encounter is exactly one of these.
 * - RESOLUTIONS of a hail — the first decisive thing the captain did with
 *   it. Recorded at most once per hail (`pending_combat.resolution`), so
 *   three deals with the same trader are one `traded`.
 *
 * There is deliberately NO `fled`: fleeing is NOT acting (walk away, let it
 * expire), which has no write path to hang a record on. Reports derive it as
 * hails − resolutions. The DB CHECK on `npc_encounter_daily.outcome` mirrors
 * this list — extending one means extending both.
 */
export const NPC_ENCOUNTER_CONTACTS = ["ambush", "hail"] as const;
export const NPC_ENCOUNTER_RESOLUTIONS = [
  "fought",
  "bribed",
  "surrendered",
  "jettisoned",
  "scanned",
  "traded",
  "robbed",
] as const;
export const NPC_ENCOUNTER_OUTCOMES = [...NPC_ENCOUNTER_CONTACTS, ...NPC_ENCOUNTER_RESOLUTIONS] as const;
export type NpcEncounterResolution = (typeof NPC_ENCOUNTER_RESOLUTIONS)[number];
export type NpcEncounterOutcome = (typeof NPC_ENCOUNTER_OUTCOMES)[number];
