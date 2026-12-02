/**
 * game_config reader — pulled forward from S1.7 just far enough for the
 * market catalog: scope override (galaxy:<id> beats global), validation on
 * load, 60s in-process TTL cache (v1 cadence). NOTIFY hot-reload replaces
 * the TTL at S1.7.
 */
import { and, eq, inArray, isNull, like, ne, sql as dsql } from "drizzle-orm";
import postgres from "postgres";
import { gameConfig, galaxies, players, type Db } from "@bbs/db";
import {
  mergeStoredHullEconomyConfig,
  validateHullEconomyConfig,
  type HullEconomyConfig,
  validateDiplomacyConfig,
  validateTechhubCatalog,
  validateMarketCatalog,
  validateBountyConfig,
  mergeStoredBountyConfig,
  validateCaptureConfig,
  validateItemsCatalog,
  mergeStoredItemsCatalog,
  mergeStoredLuxuryCatalog,
  validateLuxuryCatalog,
  type LuxuryCatalog,
  validateProgressionConfig,
  validateSmugglingConfig,
  validateSmugglingEconomy,
  validatePlanetConfig,
  validateNpcTables,
  validateOrdnanceCatalog,
  validateShipCatalog,
  deriveCatalogGatesForCurve,
  type DiplomacyConfig,
  type TechhubCatalog,
  type CommodityRow,
  type MarketCatalog,
  type MarketTuningConfig,
  type BountyConfig,
  type CaptureConfig,
  type ItemsCatalog,
  type ContrabandCatalog,
  type ProgressionConfig,
  type SmugglingConfig,
  type PlanetConfig,
  type NpcTablesConfig,
  type OrdnanceCatalog,
  type PortArchetypeRow,
  type ShipCatalog,
  type TaxRow,
  DEFAULT_CAPTURE_CONFIG,
  DEFAULT_CORP_ALIGNMENT_CONFIG,
  validateCorpAlignmentConfig,
  type CorpAlignmentConfig,
  DEFAULT_PLANET_CONFIG,
  DEFAULT_SHIP_CATALOG,
  DEFAULT_LIMPET_CONFIG,
  validateLimpetConfig,
  type LimpetConfig,
  DEFAULT_META_SOCIAL_CONFIG,
  validateMetaSocialConfig,
  type MetaSocialConfig,
  DEFAULT_ROLES_CONFIG,
  validateRolesConfig,
  type RolesConfig,
  DEFAULT_MERCENARIES_CONFIG,
  mergeStoredBankConfig,
  validateBankConfig,
  type BankConfig,
  validateMercenariesConfig,
  type MercenariesConfig,
  DEFAULT_TRADER_INTERACTIONS_CONFIG,
  validateTraderInteractionsConfig,
  type TraderInteractionsConfig,
  mergeStoredIntelConfig,
  validateIntelConfig,
  type IntelConfig,
  DEFAULT_TURN_COSTS_CONFIG,
  validateTurnCostsConfig,
  planTurnRegimeSwitch,
  migrateTurnTank,
  type TurnCostsConfig,
  DEFAULT_DEFENSE_CONTRACT_CONFIG,
  validateDefenseContractConfig,
  type DefenseContractConfig,
  DEFAULT_EVENT_TEMPLATE_CATALOG,
  DEFAULT_FACTION_CONFIG,
  validateFactionConfig,
  type FactionConfig,
  DEFAULT_SEASON_CONFIG,
  validateSeasonConfig,
  type SeasonConfig,
  mergeStoredSeasonScoringConfig,
  validateSeasonScoringConfig,
  type SeasonScoringConfig,
  DEFAULT_GOALS_CATALOG,
  DEFAULT_HAZARD_DAMAGE_CONFIG,
  DEFAULT_STREAKS_CONFIG,
  DEFAULT_SIGNUP_CONFIG,
  validateSignupConfig,
  type SignupConfig,
  mergeStoredSiteConfig,
  validateSiteConfig,
  type SiteConfig,
  DEFAULT_MAINTENANCE_CONFIG,
  DEFAULT_CLIENT_GATE_CONFIG,
  normalizeMaintenanceConfig,
  normalizeClientGate,
  type MaintenanceConfig,
  type ClientGateConfig,
  DEFAULT_PUSH_CONFIG,
  PUSH_CONFIG_KEY,
  pushConfig,
  type PushConfig,
  validateHazardDamageConfig,
  type HazardDamageConfig,
  validateEventTemplateCatalog,
  validateGoalsCatalog,
  validateStreaksConfig,
  type EventTemplateCatalog,
  type GoalsCatalog,
  type StreaksConfig,
} from "@bbs/domain";

const MARKET_KEYS = ["commodities", "port_archetypes", "tax_tables", "market_tuning"] as const;
const CACHE_TTL_MS = 60_000;

/** game_config keys for the platform safety rails — THE one copy (router + console + tests). */
export const MAINTENANCE_CONFIG_KEY = "maintenance";
export const CLIENT_GATE_CONFIG_KEY = "client_gate";

const cache = new Map<string, { catalog: MarketCatalog; expiresAt: number }>();

export class ConfigError extends Error {}

// ---------------------------------------------------------------------------
// Stored-row normalizers — the merge/backfill each loader applies BEFORE its
// validator runs (partial rows are legal in storage; the loader judges the
// MERGED result). Exported for admin.config.set's write-time validation
// (apps/game/src/util/configValidators.ts): the write path must judge exactly
// what the load path will judge, or partial pastes that load fine today would
// start failing at the console. ONE copy of the merge semantics — the loaders
// below call these same functions.
// ---------------------------------------------------------------------------

/**
 * Hull spec §8 + item 20 + epic hulls (2026-07-15): stored catalogs predating
 * newer fields get the defaults merged in (stored values win when present),
 * and grant-only epic classes are appended when absent.
 */
export function mergeStoredShipCatalog(raw: ShipCatalog): ShipCatalog {
  return {
    ...raw,
    repair: { ...DEFAULT_SHIP_CATALOG.repair, ...raw.repair },
    restock: { ...DEFAULT_SHIP_CATALOG.restock, ...raw.restock },
    classes: [
      ...raw.classes.map((c) => {
        const def = DEFAULT_SHIP_CATALOG.classes.find((d) => d.key === c.key);
        return {
          ...c,
          baseStats: { ...c.baseStats, hull: c.baseStats.hull ?? def?.baseStats.hull ?? 100 },
          upgradeCaps: { ...c.upgradeCaps, hull: c.upgradeCaps.hull ?? 0 },
          baseCosts: { ...c.baseCosts, hull: c.baseCosts.hull ?? def?.baseCosts.hull ?? 100 },
        };
      }),
      ...DEFAULT_SHIP_CATALOG.classes.filter((d) => d.epic && !raw.classes.some((c) => c.key === d.key)),
    ],
  };
}

/** Hull spec §8: new fields (defeatLossRate) default in for stored configs. */
export function mergeStoredCaptureConfig(stored: Partial<CaptureConfig>): CaptureConfig {
  return { ...DEFAULT_CAPTURE_CONFIG, ...stored };
}

/**
 * Siege (item 22) / defense (planet-sector-defense §7) / tradingPost (gap
 * #41) blocks default in field-by-field for stored configs predating them.
 */
export function mergeStoredPlanetConfig(stored: Partial<PlanetConfig>): PlanetConfig {
  return {
    ...DEFAULT_PLANET_CONFIG,
    ...stored,
    siege: { ...DEFAULT_PLANET_CONFIG.siege, ...(stored.siege ?? {}) },
    defense: { ...DEFAULT_PLANET_CONFIG.defense, ...(stored.defense ?? {}) },
    tradingPost: { ...DEFAULT_PLANET_CONFIG.tradingPost, ...(stored.tradingPost ?? {}) },
    armory: { ...DEFAULT_PLANET_CONFIG.armory, ...(stored.armory ?? {}) },
  };
}

/** §9: field-by-field over the defaults — `{"enabled": true}` alone is a legal row. */
export function mergeStoredCorpAlignmentConfig(stored: Partial<CorpAlignmentConfig>): CorpAlignmentConfig {
  return { ...DEFAULT_CORP_ALIGNMENT_CONFIG, ...stored } as CorpAlignmentConfig;
}

/**
 * Announcements/rename stay PARTIAL through the loader on purpose (readers go
 * through their accessors and get the shipped defaults); the denylist falls
 * back when absent or malformed.
 */
export function mergeStoredMetaSocialConfig(stored: Partial<MetaSocialConfig>): MetaSocialConfig {
  return {
    profanityDenylist: Array.isArray(stored.profanityDenylist)
      ? stored.profanityDenylist.map(String)
      : DEFAULT_META_SOCIAL_CONFIG.profanityDenylist,
    // `announcements` (retired 2026-09-30) is dropped on read — see MetaSocialConfig.
    ...(stored.rename && typeof stored.rename === "object" ? { rename: stored.rename } : {}),
    ...(stored.chat && typeof stored.chat === "object" ? { chat: stored.chat } : {}),
  };
}

export function mergeStoredMercenariesConfig(stored: Partial<MercenariesConfig>): MercenariesConfig {
  return { ...DEFAULT_MERCENARIES_CONFIG, ...stored } as MercenariesConfig;
}

/** Nested blocks merge field-by-field so a partial override keeps validating. */
export function mergeStoredTraderInteractionsConfig(stored: Partial<TraderInteractionsConfig>): TraderInteractionsConfig {
  return {
    ...DEFAULT_TRADER_INTERACTIONS_CONFIG,
    ...stored,
    contraband: { ...DEFAULT_TRADER_INTERACTIONS_CONFIG.contraband, ...(stored.contraband ?? {}) },
    rob: { ...DEFAULT_TRADER_INTERACTIONS_CONFIG.rob, ...(stored.rob ?? {}) },
  };
}

export function mergeStoredSignupConfig(stored: Partial<SignupConfig>): SignupConfig {
  return { ...DEFAULT_SIGNUP_CONFIG, ...stored };
}

/** Stored rows predating newer catalog keys get the defaults merged in (stored values win). */
export function mergeStoredTurnCostsConfig(stored: Partial<TurnCostsConfig>): TurnCostsConfig {
  return { ...DEFAULT_TURN_COSTS_CONFIG, ...stored, costs: { ...DEFAULT_TURN_COSTS_CONFIG.costs, ...(stored.costs ?? {}) } };
}

/** Epic ladders (2026-07-15): stored catalogs predating them get the defaults backfilled. */
export function mergeStoredGoalsCatalog(raw: GoalsCatalog): GoalsCatalog {
  const candidate = { ...raw };
  if (!candidate.epicGoals) candidate.epicGoals = DEFAULT_GOALS_CATALOG.epicGoals ?? [];
  return candidate;
}

export function mergeStoredFactionConfig(stored: Partial<FactionConfig>): FactionConfig {
  return { ...DEFAULT_FACTION_CONFIG, ...stored } as FactionConfig;
}

export function mergeStoredSeasonConfig(stored: Partial<SeasonConfig>): SeasonConfig {
  return { ...DEFAULT_SEASON_CONFIG, ...stored } as SeasonConfig;
}

export async function getMarketCatalog(db: Db, galaxyId: string, now = new Date()): Promise<MarketCatalog> {
  const cached = cache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.catalog;

  const rows = await db
    .select({ scope: gameConfig.scope, key: gameConfig.key, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(
        inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]),
        inArray(gameConfig.key, [...MARKET_KEYS]),
        eq(gameConfig.active, true)
      )
    );

  const byKey = new Map<string, unknown>();
  for (const scope of ["global", `galaxy:${galaxyId}`]) {
    for (const row of rows) if (row.scope === scope) byKey.set(row.key, row.value); // galaxy pass overwrites global
  }
  const missing = MARKET_KEYS.filter((k) => !byKey.has(k));
  if (missing.length > 0) {
    throw new ConfigError(`market catalog config missing: ${missing.join(", ")} — run seedMarketConfig`);
  }

  const catalog: MarketCatalog = {
    commodities: byKey.get("commodities") as CommodityRow[],
    archetypes: byKey.get("port_archetypes") as PortArchetypeRow[],
    taxTable: byKey.get("tax_tables") as Record<string, TaxRow>,
    tuning: byKey.get("market_tuning") as MarketTuningConfig,
  };
  const errors = validateMarketCatalog(catalog);
  if (errors.length > 0) throw new ConfigError(`market catalog invalid:\n${errors.join("\n")}`);

  cache.set(galaxyId, { catalog, expiresAt: now.getTime() + CACHE_TTL_MS });
  return catalog;
}

const shipCache = new Map<string, { catalog: ShipCatalog; expiresAt: number }>();

export async function getShipCatalog(db: Db, galaxyId: string, now = new Date()): Promise<ShipCatalog> {
  const cached = shipCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.catalog;

  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(
        inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]),
        eq(gameConfig.key, "ship_classes"),
        eq(gameConfig.active, true)
      )
    );
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  if (!value) throw new ConfigError("ship_classes config missing — run seedShipCatalog");

  // Hull spec §8: stored catalogs predating the hull stat get the default
  // hull fields merged in (stored values win when present).
  const catalog = mergeStoredShipCatalog(value as ShipCatalog);
  const errors = validateShipCatalog(catalog);
  if (errors.length > 0) throw new ConfigError(`ship catalog invalid:\n${errors.join("\n")}`);

  // 100-ladder (2026-08-16): a PINNED galaxy runs its own divisor, so the
  // catalog's absolute XP gates — baked for the default curve — are wrong for
  // it by exactly the divisor ratio (on a 30-day sprint the baked T5 gate
  // exceeds the season's entire reachable XP). Re-express them on the
  // galaxy's own curve. Legacy galaxies (no pinned row → no seasonPinned
  // flag) are served verbatim: their stored absolutes are the curve they were
  // baked for, and mid-season gates must never move.
  const derived = await (async () => {
    try {
      const progression = await getProgressionConfig(db, galaxyId, now);
      return progression.seasonPinned ? deriveCatalogGatesForCurve(catalog, progression) : catalog;
    } catch (err) {
      // No progression row at all (partially-seeded envs, catalog-only
      // tests): nothing to derive against — verbatim is correct.
      if (err instanceof ConfigError) return catalog;
      throw err;
    }
  })();

  shipCache.set(galaxyId, { catalog: derived, expiresAt: now.getTime() + CACHE_TTL_MS });
  return derived;
}

const npcCache = new Map<string, { tables: NpcTablesConfig; expiresAt: number }>();

export async function getNpcTables(db: Db, galaxyId: string, now = new Date()): Promise<NpcTablesConfig> {
  const cached = npcCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.tables;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(
        inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]),
        eq(gameConfig.key, "npc_tables"),
        eq(gameConfig.active, true)
      )
    );
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  if (!value) throw new ConfigError("npc_tables config missing — run seedNpcTables");
  const tables = value as NpcTablesConfig;
  const errors = validateNpcTables(tables);
  if (errors.length > 0) throw new ConfigError(`npc tables invalid:\n${errors.join("\n")}`);
  npcCache.set(galaxyId, { tables, expiresAt: now.getTime() + CACHE_TTL_MS });
  return tables;
}

const captureCache = new Map<string, { config: CaptureConfig; expiresAt: number }>();

export async function getCaptureConfig(db: Db, galaxyId: string, now = new Date()): Promise<CaptureConfig> {
  const cached = captureCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(
        inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]),
        eq(gameConfig.key, "capture_config"),
        eq(gameConfig.active, true)
      )
    );
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  if (!value) throw new ConfigError("capture_config missing — run seedCaptureConfig");
  // Hull spec §8: new fields (defeatLossRate) default in for stored configs.
  const config = mergeStoredCaptureConfig(value as Partial<CaptureConfig>);
  const errors = validateCaptureConfig(config);
  if (errors.length > 0) throw new ConfigError(`capture config invalid:\n${errors.join("\n")}`);
  captureCache.set(galaxyId, { config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return config;
}

const bountyCache = new Map<string, { config: BountyConfig; expiresAt: number }>();

export async function getBountyConfig(db: Db, galaxyId: string, now = new Date()): Promise<BountyConfig> {
  const cached = bountyCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(
        inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]),
        eq(gameConfig.key, "bounty_config"),
        eq(gameConfig.active, true)
      )
    );
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  if (!value) throw new ConfigError("bounty_config missing — run seedBountyConfig");
  // Merge-on-load (#415): stored rows predate the heat-decay knobs.
  const config = mergeStoredBountyConfig(value as Partial<BountyConfig>);
  const errors = validateBountyConfig(config);
  if (errors.length > 0) throw new ConfigError(`bounty config invalid:\n${errors.join("\n")}`);
  bountyCache.set(galaxyId, { config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return config;
}

const planetCache = new Map<string, { config: PlanetConfig; expiresAt: number }>();

export async function getPlanetConfig(db: Db, galaxyId: string, now = new Date()): Promise<PlanetConfig> {
  const cached = planetCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(
        inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]),
        eq(gameConfig.key, "planet_config"),
        eq(gameConfig.active, true)
      )
    );
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  if (!value) throw new ConfigError("planet_config missing — run seedPlanetConfig");
  // Siege block (walkthrough item 22) + defense block (planet-sector-defense
  // spec §7): new fields default in for stored configs, so live galaxies need
  // no console paste to get planetary minelaying.
  const config = mergeStoredPlanetConfig(value as Partial<PlanetConfig>);
  const errors = validatePlanetConfig(config);
  if (errors.length > 0) throw new ConfigError(`planet config invalid:\n${errors.join("\n")}`);
  planetCache.set(galaxyId, { config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return config;
}

const itemsCache = new Map<string, { catalog: ItemsCatalog; expiresAt: number }>();

export async function getItemsCatalog(db: Db, galaxyId: string, now = new Date()): Promise<ItemsCatalog> {
  const cached = itemsCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.catalog;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]), eq(gameConfig.key, "items"), eq(gameConfig.active, true))
    );
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  if (!value) throw new ConfigError("items config missing — run seedItemsCatalog");
  // #381: stored catalogs predating the cloak tiers get them appended.
  const catalog = mergeStoredItemsCatalog(value as ItemsCatalog);
  const errors = validateItemsCatalog(catalog);
  if (errors.length > 0) throw new ConfigError(`items catalog invalid:\n${errors.join("\n")}`);
  itemsCache.set(galaxyId, { catalog, expiresAt: now.getTime() + CACHE_TTL_MS });
  return catalog;
}

const luxuryCache = new Map<string, { catalog: LuxuryCatalog; expiresAt: number }>();

/**
 * Luxury catalog (#380, key `luxury_catalog`). Defaults fallback: live
 * galaxies need NO console paste; a stored partial row merges item-by-item.
 */
export async function getLuxuryCatalog(db: Db, galaxyId: string, now = new Date()): Promise<LuxuryCatalog> {
  const cached = luxuryCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.catalog;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]), eq(gameConfig.key, "luxury_catalog"), eq(gameConfig.active, true))
    );
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  const catalog = mergeStoredLuxuryCatalog((value ?? null) as Partial<LuxuryCatalog> | null);
  const errors = validateLuxuryCatalog(catalog);
  if (errors.length > 0) throw new ConfigError(`luxury_catalog invalid:\n${errors.join("\n")}`);
  luxuryCache.set(galaxyId, { catalog, expiresAt: now.getTime() + CACHE_TTL_MS });
  return catalog;
}

const smugglingCache = new Map<string, { contraband: ContrabandCatalog; config: SmugglingConfig; expiresAt: number }>();

/** Loads BOTH smuggling keys and validates §7.1 against the live market catalog. */
export async function getSmugglingConfig(
  db: Db,
  galaxyId: string,
  now = new Date()
): Promise<{ contraband: ContrabandCatalog; config: SmugglingConfig }> {
  const cached = smugglingCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return { contraband: cached.contraband, config: cached.config };
  const rows = await db
    .select({ scope: gameConfig.scope, key: gameConfig.key, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(
        inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]),
        inArray(gameConfig.key, ["contraband", "smuggling_config"]),
        eq(gameConfig.active, true)
      )
    );
  const pick = (key: string) => {
    const scoped = rows.find((r) => r.key === key && r.scope !== "global") ?? rows.find((r) => r.key === key);
    return scoped?.value;
  };
  const contraband = pick("contraband") as ContrabandCatalog | undefined;
  const config = pick("smuggling_config") as SmugglingConfig | undefined;
  if (!contraband || !config) throw new ConfigError("smuggling config missing — run seedSmugglingConfig");
  const market = await getMarketCatalog(db, galaxyId, now);
  const errors = [...validateSmugglingConfig(config), ...validateSmugglingEconomy(contraband, config, market)];
  if (errors.length > 0) throw new ConfigError(`smuggling config invalid:\n${errors.join("\n")}`);
  smugglingCache.set(galaxyId, { contraband, config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return { contraband, config };
}

/**
 * THE season XP dial (`galaxies.config.xpMultiplier`), read through ONE
 * accessor.
 *
 * This shape — `Number((row?.config as {xpMultiplier?: number})?.xpMultiplier
 * ?? 1)` — was hand-inlined at eight call sites across four routers and three
 * repos, which is a mirror by any other name (design guardrail: one copy of
 * every constant). Two faucets, NPC kills and fleet strikes, simply forgot it
 * and awarded unscaled XP — so turning the dial skewed a season's XP mix
 * instead of scaling it.
 *
 * Fails OPEN to 1: an unreadable or absent galaxy row must never zero out a
 * player's XP.
 */
const xpMultiplierCache = new Map<string, { value: number; expiresAt: number }>();

export async function getXpMultiplier(db: Db, galaxyId: string, now = new Date()): Promise<number> {
  // TTL-cached like every config sibling (2026-08-16 review, finding 8):
  // uncached, centralizing the accessor had put a live galaxies SELECT inside
  // every XP-awarding transaction — thousands of redundant reads per minute
  // on the hottest paths, for a value that changes at most once per admin
  // dial-turn. The dial lives on galaxies.config (not game_config); its one
  // sanctioned writer, setGalaxyXpMultiplier (console, #334), broadcasts on
  // pg_notify('bbs_config') like setGameConfig, so a dial-turn reaches every
  // instance at NOTIFY latency. A raw SQL edit still waits out the TTL.
  const cached = xpMultiplierCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.value;
  const rows = await db
    .select({ config: galaxies.config })
    .from(galaxies)
    .where(eq(galaxies.id, galaxyId))
    .limit(1);
  const raw = (rows[0]?.config as { xpMultiplier?: unknown } | undefined)?.xpMultiplier;
  const value = Number(raw);
  const multiplier = Number.isFinite(value) && value >= 0 ? value : 1;
  xpMultiplierCache.set(galaxyId, { value: multiplier, expiresAt: now.getTime() + CACHE_TTL_MS });
  return multiplier;
}

const progressionCache = new Map<string, { config: ProgressionConfig; expiresAt: number }>();

export async function getProgressionConfig(db: Db, galaxyId: string, now = new Date()): Promise<ProgressionConfig> {
  const cached = progressionCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]), eq(gameConfig.key, "progression"), eq(gameConfig.active, true))
    );
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  if (!value) throw new ConfigError("progression config missing — run seedProgressionConfig");
  const config = value as ProgressionConfig;
  // STRUCTURAL checks only — this throw kills every request for the galaxy,
  // so it may only fire on a config that is genuinely unusable. Season-PACING
  // judgements (does the ladder fit the window?) are enforced where config is
  // written: validateProgressionConfigForWrite, via the season pinner, the
  // seed, and admin.config.set. A mis-tuned season must still serve.
  const errors = validateProgressionConfig(config);
  if (errors.length > 0) throw new ConfigError(`progression config invalid:\n${errors.join("\n")}`);
  progressionCache.set(galaxyId, { config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return config;
}

const diplomacyCache = new Map<string, { config: DiplomacyConfig; expiresAt: number }>();

export async function getDiplomacyConfig(db: Db, galaxyId: string, now = new Date()): Promise<DiplomacyConfig> {
  const cached = diplomacyCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]), eq(gameConfig.key, "diplomacy"), eq(gameConfig.active, true))
    );
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  if (!value) throw new ConfigError("diplomacy config missing — run seedDiplomacyConfig");
  const config = value as DiplomacyConfig;
  const errors = validateDiplomacyConfig(config);
  if (errors.length > 0) throw new ConfigError(`diplomacy config invalid:\n${errors.join("\n")}`);
  diplomacyCache.set(galaxyId, { config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return config;
}

const techhubCache = new Map<string, { catalog: TechhubCatalog; expiresAt: number }>();

export async function getTechhubCatalog(db: Db, galaxyId: string, now = new Date()): Promise<TechhubCatalog> {
  const cached = techhubCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.catalog;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(and(inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]), eq(gameConfig.key, "techhub"), eq(gameConfig.active, true)));
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  if (!value) throw new ConfigError("techhub catalog missing — run seedTechhubCatalog");
  const catalog = value as TechhubCatalog;
  const errors = validateTechhubCatalog(catalog);
  if (errors.length > 0) throw new ConfigError(`techhub catalog invalid:\n${errors.join("\n")}`);
  techhubCache.set(galaxyId, { catalog, expiresAt: now.getTime() + CACHE_TTL_MS });
  return catalog;
}

/** Test hook: drop cached catalogs (config edits mid-suite). */
const turnCostsCache = new Map<string, { config: TurnCostsConfig; expiresAt: number }>();

/**
 * Progression spec §5 leg 4: per-action turn costs + cycle knobs. Falls back
 * to the shipped defaults when unseeded (live galaxies predate the row);
 * stored rows predating newer catalog keys get the defaults merged in
 * (stored values win; same doctrine as the ship-catalog hull backfill);
 * overrides validate hard — unknown cost keys still fail closed.
 */
export async function getTurnCosts(db: Db, galaxyId: string, now = new Date()): Promise<TurnCostsConfig> {
  const cached = turnCostsCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]), eq(gameConfig.key, "turn_costs"), eq(gameConfig.active, true))
    );
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  const stored = value as Partial<TurnCostsConfig> | undefined;
  const config: TurnCostsConfig = stored ? mergeStoredTurnCostsConfig(stored) : DEFAULT_TURN_COSTS_CONFIG;
  const errors = validateTurnCostsConfig(config);
  if (errors.length > 0) throw new ConfigError(`turn_costs config invalid:\n${errors.join("\n")}`);
  turnCostsCache.set(galaxyId, { config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return config;
}

const hazardCache = new Map<string, { config: HazardDamageConfig; expiresAt: number }>();

/**
 * Hazard entry damage (`hazard_damage`) — falls back to the v1-matched
 * defaults when unseeded (live galaxies predate the row); overrides
 * validate hard.
 */
export async function getHazardConfig(db: Db, galaxyId: string, now = new Date()): Promise<HazardDamageConfig> {
  const cached = hazardCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(
        inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]),
        eq(gameConfig.key, "hazard_damage"),
        eq(gameConfig.active, true)
      )
    );
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  const config = value ? (value as HazardDamageConfig) : DEFAULT_HAZARD_DAMAGE_CONFIG;
  const errors = validateHazardDamageConfig(config);
  if (errors.length > 0) throw new ConfigError(`hazard_damage config invalid:\n${errors.join("\n")}`);
  hazardCache.set(galaxyId, { config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return config;
}

const defenseCache = new Map<string, { config: DefenseContractConfig; expiresAt: number }>();

/**
 * Defense contracts (`defense_contracts`, §16) — falls back to the shipped
 * defaults when unseeded (live galaxies predate the row); overrides
 * validate hard.
 */
export async function getDefenseContractConfig(db: Db, galaxyId: string, now = new Date()): Promise<DefenseContractConfig> {
  const cached = defenseCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(
        inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]),
        eq(gameConfig.key, "defense_contracts"),
        eq(gameConfig.active, true)
      )
    );
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  const config = value ? (value as DefenseContractConfig) : DEFAULT_DEFENSE_CONTRACT_CONFIG;
  const errors = validateDefenseContractConfig(config);
  if (errors.length > 0) throw new ConfigError(`defense_contracts config invalid:\n${errors.join("\n")}`);
  defenseCache.set(galaxyId, { config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return config;
}

const corpAlignmentCache = new Map<string, { config: CorpAlignmentConfig; expiresAt: number }>();

/**
 * Corp alignment (`corp_alignment`) — the FIRST corps config key (their other
 * knobs are compile-time constants in @bbs/domain corps.ts by design).
 *
 * Absent row ⇒ the shipped defaults, which have `enabled: false` (spec §9
 * step 2: the feature ships dark). Stored rows are merged field-by-field
 * over the defaults, so a live galaxy that pastes only `{"enabled": true}`
 * inherits every other knob — no console paste is required to adopt the
 * feature's tuning. `hostileLevyPp` validates against THIS galaxy's real
 * `capture.occupationLevyPp`, not the default.
 */
export async function getCorpAlignmentConfig(db: Db, galaxyId: string, now = new Date()): Promise<CorpAlignmentConfig> {
  const cached = corpAlignmentCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(
        inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]),
        eq(gameConfig.key, "corp_alignment"),
        eq(gameConfig.active, true)
      )
    );
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  const config: CorpAlignmentConfig = value
    ? mergeStoredCorpAlignmentConfig(value as Partial<CorpAlignmentConfig>)
    : DEFAULT_CORP_ALIGNMENT_CONFIG;
  const capture = await getCaptureConfig(db, galaxyId, now);
  const errors = validateCorpAlignmentConfig(config, capture.occupationLevyPp);
  if (errors.length > 0) throw new ConfigError(`corp_alignment config invalid:\n${errors.join("\n")}`);
  corpAlignmentCache.set(galaxyId, { config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return config;
}

const metaSocialCache = new Map<string, { config: MetaSocialConfig; expiresAt: number }>();

/** Meta-social spec §1: profanity denylist is CONFIG data; absent row = v1's default list. */
export async function getMetaSocialConfig(db: Db, galaxyId: string, now = new Date()): Promise<MetaSocialConfig> {
  const cached = metaSocialCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(
        inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]),
        eq(gameConfig.key, "meta_social"),
        eq(gameConfig.active, true)
      )
    );
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  const config = mergeStoredMetaSocialConfig((value ?? {}) as Partial<MetaSocialConfig>);
  const errors = validateMetaSocialConfig(config);
  if (errors.length > 0) throw new ConfigError(`meta_social config invalid:\n${errors.join("\n")}`);
  metaSocialCache.set(galaxyId, { config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return config;
}


const rolesCache = new Map<string, { config: RolesConfig; expiresAt: number }>();

/**
 * Roles config (`roles`, meta-social spec §6) — derived role thresholds and
 * perk rates. Per-galaxy override beats global; falls back to the spec
 * defaults when unseeded; overrides validate hard.
 */
export async function getRolesConfig(db: Db, galaxyId: string, now = new Date()): Promise<RolesConfig> {
  const cached = rolesCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(
        inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]),
        eq(gameConfig.key, "roles"),
        eq(gameConfig.active, true)
      )
    );
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  const config = value ? (value as RolesConfig) : DEFAULT_ROLES_CONFIG;
  const errors = validateRolesConfig(config);
  if (errors.length > 0) throw new ConfigError(`roles config invalid:\n${errors.join("\n")}`);
  rolesCache.set(galaxyId, { config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return config;
}

const mercenariesCache = new Map<string, { config: MercenariesConfig; expiresAt: number }>();

/**
 * Mercenaries config (`mercenaries`, spec §7) — the retinue tier ladder,
 * wage cap and faction lines. Falls back to the shipped defaults when
 * unseeded, so LIVE galaxies hire without a console paste; overrides
 * validate hard (fail-to-load on a non-monotonic ladder).
 */
export async function getMercenariesConfig(db: Db, galaxyId: string, now = new Date()): Promise<MercenariesConfig> {
  const cached = mercenariesCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]), eq(gameConfig.key, "mercenaries"), eq(gameConfig.active, true))
    );
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  const config = value ? mergeStoredMercenariesConfig(value as Partial<MercenariesConfig>) : DEFAULT_MERCENARIES_CONFIG;
  const errors = validateMercenariesConfig(config);
  if (errors.length > 0) throw new ConfigError(`mercenaries config invalid:\n${errors.join("\n")}`);
  mercenariesCache.set(galaxyId, { config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return config;
}

const hullEconomyCache = new Map<string, { config: HullEconomyConfig; expiresAt: number }>();

/** game_config key for the per-season hull economy rules (#395 loot caps, #396 rung refund). */
export const HULL_ECONOMY_CONFIG_KEY = "hull_economy";

/**
 * Hull economy rules (`hull_economy`). NO defaults fallback, deliberately: an
 * unseeded galaxy (the live season) resolves to LEGACY — every field absent,
 * today's behaviour exactly. New seasons get the next-season values pinned at
 * creation (pinSeasonHullEconomy); a partial row keeps legacy for the fields
 * it omits.
 */
export async function getHullEconomyConfig(db: Db, galaxyId: string, now = new Date()): Promise<HullEconomyConfig> {
  const cached = hullEconomyCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(
        inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]),
        eq(gameConfig.key, HULL_ECONOMY_CONFIG_KEY),
        eq(gameConfig.active, true)
      )
    );
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  const config = mergeStoredHullEconomyConfig(value as Partial<HullEconomyConfig> | undefined);
  const errors = validateHullEconomyConfig(config);
  if (errors.length > 0) throw new ConfigError(`hull_economy config invalid:\n${errors.join("\n")}`);
  hullEconomyCache.set(galaxyId, { config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return config;
}

const bankCache = new Map<string, { config: BankConfig; expiresAt: number }>();

/** game_config key for the bank (bank spec §7 reserved it). */
export const BANK_CONFIG_KEY = "bank_config";

/**
 * Bank config (`bank_config` — #382 bonds + the sink-funded pool). Defaults
 * fallback: LIVE galaxies need NO console paste; `bonds` merges field-by-field,
 * `poolFeedBps` replaces whole when stored (so a paste can drop a category).
 */
export async function getBankConfig(db: Db, galaxyId: string, now = new Date()): Promise<BankConfig> {
  const cached = bankCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]), eq(gameConfig.key, BANK_CONFIG_KEY), eq(gameConfig.active, true))
    );
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  const config = mergeStoredBankConfig((value ?? {}) as Partial<BankConfig>);
  const errors = validateBankConfig(config);
  if (errors.length > 0) throw new ConfigError(`bank_config invalid:\n${errors.join("\n")}`);
  bankCache.set(galaxyId, { config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return config;
}

const intelCache = new Map<string, { config: IntelConfig; expiresAt: number }>();

/**
 * Sector intel config (`intel` — #374 informants, #414 buoy alert gate).
 * Defaults fallback: live galaxies need NO console paste; the informant block
 * merges field-by-field so a partial override keeps validating.
 */
export async function getIntelConfig(db: Db, galaxyId: string, now = new Date()): Promise<IntelConfig> {
  const cached = intelCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(and(inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]), eq(gameConfig.key, "intel"), eq(gameConfig.active, true)));
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  const config = mergeStoredIntelConfig((value ?? {}) as Partial<IntelConfig>);
  const errors = validateIntelConfig(config);
  if (errors.length > 0) throw new ConfigError(`intel config invalid:\n${errors.join("\n")}`);
  intelCache.set(galaxyId, { config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return config;
}

const traderInteractionsCache = new Map<string, { config: TraderInteractionsConfig; expiresAt: number }>();

/**
 * Trader interaction config (`trader_interactions`, spec §7) — roadside deal
 * markups, manifest depth, contraband gradient and the robbery consequence
 * ledger. Defaults fallback (no paste needed on live galaxies); nested blocks
 * merge field-by-field so a partial override keeps validating.
 */
export async function getTraderInteractionsConfig(
  db: Db,
  galaxyId: string,
  now = new Date()
): Promise<TraderInteractionsConfig> {
  const cached = traderInteractionsCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(
        inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]),
        eq(gameConfig.key, "trader_interactions"),
        eq(gameConfig.active, true)
      )
    );
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  const config = mergeStoredTraderInteractionsConfig((value ?? {}) as Partial<TraderInteractionsConfig>);
  const errors = validateTraderInteractionsConfig(config);
  if (errors.length > 0) throw new ConfigError(`trader_interactions config invalid:\n${errors.join("\n")}`);
  traderInteractionsCache.set(galaxyId, { config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return config;
}

const streaksCache = new Map<string, { config: StreaksConfig; expiresAt: number }>();

/** Streaks config (missions spec §4) — global scope, defaults fallback. */
export async function getStreaksConfig(db: Db, now = new Date()): Promise<StreaksConfig> {
  const cached = streaksCache.get("global");
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  const rows = await db
    .select({ value: gameConfig.value })
    .from(gameConfig)
    .where(and(eq(gameConfig.scope, "global"), eq(gameConfig.key, "streaks"), eq(gameConfig.active, true)));
  let config = DEFAULT_STREAKS_CONFIG;
  if (rows[0]?.value) {
    const candidate = rows[0].value as StreaksConfig;
    const errors = validateStreaksConfig(candidate);
    if (errors.length > 0) throw new ConfigError(`streaks config invalid:\n${errors.join("\n")}`);
    config = candidate;
  }
  streaksCache.set("global", { config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return config;
}

const signupCache = new Map<string, { config: SignupConfig; expiresAt: number }>();

/**
 * Signup screening (`signup`) — the disposable-email blocklist that replaced
 * v1's `beforeUserCreated` trigger. GLOBAL scope (accounts are not seasonal),
 * defaults fallback so no paste is needed; `extraDisposableEmailDomains` /
 * `allowedEmailDomains` let an operator extend or un-block one domain
 * without re-pasting the whole list.
 */
export async function getSignupConfig(db: Db, now = new Date()): Promise<SignupConfig> {
  const cached = signupCache.get("global");
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  const rows = await db
    .select({ value: gameConfig.value })
    .from(gameConfig)
    .where(and(eq(gameConfig.scope, "global"), eq(gameConfig.key, "signup"), eq(gameConfig.active, true)));
  const config = mergeStoredSignupConfig((rows[0]?.value ?? {}) as Partial<SignupConfig>);
  const errors = validateSignupConfig(config);
  if (errors.length > 0) throw new ConfigError(`signup config invalid:\n${errors.join("\n")}`);
  signupCache.set("global", { config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return config;
}

/** THE one copy of the `site` settings' key and scope (router, validators, CLI, tests). */
export const SITE_CONFIG_KEY = "site";
export const SITE_CONFIG_SCOPE = "global";
const siteCache = new Map<string, { config: SiteConfig; expiresAt: number }>();

/**
 * The BBS's own settings (`site`: name, sysop contact, message of the day,
 * sign-up policy and invite code — @bbs/domain site.ts). GLOBAL scope,
 * defaults fallback: with no row stored the BBS is unnamed and sign-up is
 * open, so nothing needs pasting on a live galaxy.
 *
 * An invalid stored row throws, like every loader here except the safety
 * rails: the sign-up policy is read from this, and "the row is broken" must
 * mean "nobody signs up" (a 500), never "everybody may".
 */
export async function getSiteConfig(db: Db, now = new Date()): Promise<SiteConfig> {
  const cached = siteCache.get("global");
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  const rows = await db
    .select({ value: gameConfig.value })
    .from(gameConfig)
    .where(and(eq(gameConfig.scope, SITE_CONFIG_SCOPE), eq(gameConfig.key, SITE_CONFIG_KEY), eq(gameConfig.active, true)));
  const config = mergeStoredSiteConfig((rows[0]?.value ?? {}) as Partial<SiteConfig>);
  const errors = validateSiteConfig(config);
  if (errors.length > 0) throw new ConfigError(`site config invalid:\n${errors.join("\n")}`);
  siteCache.set("global", { config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return config;
}

// ---------------------------------------------------------------------------
// Platform safety rails (gap inventory #16 / #17) — maintenance mode + the
// client version gate. GLOBAL scope: both are properties of the DEPLOYMENT,
// not of a galaxy, and both must answer instantly for a fleet-wide incident.
//
// Three deliberate differences from every other accessor in this file:
//  1. ONE query serves BOTH keys — `maintenance` is read on the hot path
//     (every gameplay call), so it must not cost a round trip per key.
//  2. A SHORT TTL (10s, not 60s). NOTIFY normally makes this moot, but if a
//     notification is ever missed, "turn maintenance back off" must not wait
//     a minute on every instance.
//  3. IT NEVER THROWS. Every other config invalid → ConfigError → a 500.
//     Doing that here would mean a typo in the maintenance row takes the game
//     down — the exact failure this feature exists to prevent. Bad values
//     normalize to "maintenance off, gate inert" (see @bbs/domain/platform).
// ---------------------------------------------------------------------------

export interface PlatformConfig {
  maintenance: MaintenanceConfig;
  clientGate: ClientGateConfig;
}

const PLATFORM_TTL_MS = 10_000;
const platformCache = new Map<string, { config: PlatformConfig; expiresAt: number }>();

export async function getPlatformConfig(db: Db, now = new Date()): Promise<PlatformConfig> {
  const cached = platformCache.get("global");
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  let rows: { key: string; value: unknown }[] = [];
  try {
    rows = await db
      .select({ key: gameConfig.key, value: gameConfig.value })
      .from(gameConfig)
      .where(
        and(
          eq(gameConfig.scope, "global"),
          inArray(gameConfig.key, [MAINTENANCE_CONFIG_KEY, CLIENT_GATE_CONFIG_KEY]),
          eq(gameConfig.active, true)
        )
      );
  } catch {
    // A read failure must not become a wall. Serve the safe defaults and do
    // NOT cache them — the next call retries.
    return { maintenance: { ...DEFAULT_MAINTENANCE_CONFIG }, clientGate: { ...DEFAULT_CLIENT_GATE_CONFIG } };
  }
  const config: PlatformConfig = {
    maintenance: normalizeMaintenanceConfig(rows.find((r) => r.key === MAINTENANCE_CONFIG_KEY)?.value),
    clientGate: normalizeClientGate(rows.find((r) => r.key === CLIENT_GATE_CONFIG_KEY)?.value),
  };
  platformCache.set("global", { config, expiresAt: now.getTime() + PLATFORM_TTL_MS });
  return config;
}

/** Maintenance block only — the hot-path read in `playerProcedure`. */
export async function getMaintenanceConfig(db: Db, now = new Date()): Promise<MaintenanceConfig> {
  return (await getPlatformConfig(db, now)).maintenance;
}

/** Client version gate only — rides `player.me` to the client. */
export async function getClientGateConfig(db: Db, now = new Date()): Promise<ClientGateConfig> {
  return (await getPlatformConfig(db, now)).clientGate;
}

// ---------------------------------------------------------------------------
// Outbound push (gap inventory #42/#43). GLOBAL scope, like the safety rails
// above and for the same reason: one FCM sender per deployment, not per
// galaxy. Shares their three properties — a short TTL so disarming is
// immediate, a read failure that degrades to the DEFAULT rather than to an
// error, and NEVER THROWS. Here "degrade" means DISARMED: the failure mode of
// a bad config row must be silence, never a send.
// ---------------------------------------------------------------------------

export const PUSH_CONFIG_SCOPE = "global";
const pushCache = new Map<string, { config: PushConfig; expiresAt: number }>();

export async function getPushConfig(db: Db, now = new Date()): Promise<PushConfig> {
  const cached = pushCache.get("global");
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  let rows: { value: unknown }[] = [];
  try {
    rows = await db
      .select({ value: gameConfig.value })
      .from(gameConfig)
      .where(and(eq(gameConfig.scope, PUSH_CONFIG_SCOPE), eq(gameConfig.key, PUSH_CONFIG_KEY), eq(gameConfig.active, true)))
      .limit(1);
  } catch {
    // Do NOT cache a read failure — the next pass retries — and do not send.
    return { ...DEFAULT_PUSH_CONFIG };
  }
  const config = pushConfig(rows[0]?.value);
  pushCache.set("global", { config, expiresAt: now.getTime() + PLATFORM_TTL_MS });
  return config;
}

const goalsCache = new Map<string, { catalog: GoalsCatalog; expiresAt: number }>();

/** Goals catalog (missions spec §4) — per-galaxy override beats global; defaults fallback. */
export async function getGoalsCatalog(db: Db, galaxyId: string, now = new Date()): Promise<GoalsCatalog> {
  const cached = goalsCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.catalog;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]), eq(gameConfig.key, "goals"), eq(gameConfig.active, true))
    );
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  let catalog = DEFAULT_GOALS_CATALOG;
  if (value) {
    // Epic ladders (2026-07-15): stored catalogs predating them get the
    // defaults backfilled (stored epicGoals win when present).
    const candidate = mergeStoredGoalsCatalog(value as GoalsCatalog);
    const errors = validateGoalsCatalog(candidate);
    if (errors.length > 0) throw new ConfigError(`goals catalog invalid:\n${errors.join("\n")}`);
    catalog = candidate;
  }
  goalsCache.set(galaxyId, { catalog, expiresAt: now.getTime() + CACHE_TTL_MS });
  return catalog;
}


const templatesCache = new Map<string, { catalog: EventTemplateCatalog; expiresAt: number }>();

/** GM event templates (missions spec §3) — global scope, defaults fallback. */
export async function getEventTemplateCatalog(db: Db, now = new Date()): Promise<EventTemplateCatalog> {
  const cached = templatesCache.get("global");
  if (cached && cached.expiresAt > now.getTime()) return cached.catalog;
  const rows = await db
    .select({ value: gameConfig.value })
    .from(gameConfig)
    .where(and(eq(gameConfig.scope, "global"), eq(gameConfig.key, "event_templates"), eq(gameConfig.active, true)));
  let catalog = DEFAULT_EVENT_TEMPLATE_CATALOG;
  if (rows[0]?.value) {
    const candidate = rows[0].value as EventTemplateCatalog;
    const errors = validateEventTemplateCatalog(candidate);
    if (errors.length > 0) throw new ConfigError(`event templates invalid:\n${errors.join("\n")}`);
    catalog = candidate;
  }
  templatesCache.set("global", { catalog, expiresAt: now.getTime() + CACHE_TTL_MS });
  return catalog;
}

const factionCache = new Map<string, { config: FactionConfig; expiresAt: number }>();

/**
 * Faction config (`factions` — factions spec): benefit tiers, decay knob,
 * rank ladders, §4 price bands + docking threshold, standing rewards/losses,
 * §6 war weights. Falls back to the shipped defaults when unseeded; stored
 * rows from older shapes are backfilled field-by-field from the defaults
 * (same doctrine as the ship-catalog hull backfill).
 */
export async function getFactionConfig(db: Db, galaxyId: string, now = new Date()): Promise<FactionConfig> {
  const cached = factionCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(and(inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]), eq(gameConfig.key, "factions"), eq(gameConfig.active, true)));
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  const config = value ? mergeStoredFactionConfig(value as Partial<FactionConfig>) : DEFAULT_FACTION_CONFIG;
  const errors = validateFactionConfig(config);
  if (errors.length > 0) throw new ConfigError(`factions config invalid:\n${errors.join("\n")}`);
  factionCache.set(galaxyId, { config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return config;
}

const seasonCache = new Map<string, { config: SeasonConfig; expiresAt: number }>();

/**
 * Season lifecycle config (`season`) — today just the ending-countdown
 * thresholds. Defaults-fallback (no console paste needed), per-galaxy
 * override so a two-day test season can tighten 7d/3d/24h/1h to something
 * that actually fits inside it.
 */
export async function getSeasonConfig(db: Db, galaxyId: string, now = new Date()): Promise<SeasonConfig> {
  const cached = seasonCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(and(inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]), eq(gameConfig.key, "season"), eq(gameConfig.active, true)));
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  const config = value ? mergeStoredSeasonConfig(value as Partial<SeasonConfig>) : DEFAULT_SEASON_CONFIG;
  const errors = validateSeasonConfig(config);
  if (errors.length > 0) throw new ConfigError(`season config invalid:\n${errors.join("\n")}`);
  seasonCache.set(galaxyId, { config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return config;
}

const seasonScoringCache = new Map<string, { config: SeasonScoringConfig; expiresAt: number }>();

/** game_config key for Dominion + the next-season scoring rules (#386/#389/#390–#392). */
export const SEASON_SCORING_CONFIG_KEY = "season_scoring";

/**
 * Season scoring (`season_scoring`) — Dominion weights + the next-season
 * rule flags. Defaults-fallback with every flag OFF, so a galaxy with no
 * stored row (the live season) runs the Dominion PREVIEW only and keeps the
 * classic podium/overall board/awards. createSeason pins a `galaxy:<id>` row
 * with the flags ON (pinSeasonScoring). Partial rows merge over defaults.
 */
export async function getSeasonScoringConfig(db: Db, galaxyId: string, now = new Date()): Promise<SeasonScoringConfig> {
  const cached = seasonScoringCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(
        inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]),
        eq(gameConfig.key, SEASON_SCORING_CONFIG_KEY),
        eq(gameConfig.active, true)
      )
    );
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  const config = mergeStoredSeasonScoringConfig((value ?? {}) as Partial<SeasonScoringConfig>);
  const errors = validateSeasonScoringConfig(config);
  if (errors.length > 0) throw new ConfigError(`season_scoring config invalid:\n${errors.join("\n")}`);
  seasonScoringCache.set(galaxyId, { config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return config;
}

export function clearConfigCache(): void {
  hullEconomyCache.clear();
  seasonScoringCache.clear();
  bankCache.clear();
  luxuryCache.clear();
  seasonCache.clear();
  mercenariesCache.clear();
  traderInteractionsCache.clear();
  intelCache.clear();
  factionCache.clear();
  templatesCache.clear();
  streaksCache.clear();
  signupCache.clear();
  siteCache.clear();
  platformCache.clear();
  pushCache.clear();
  goalsCache.clear();
  turnCostsCache.clear();
  hazardCache.clear();
  defenseCache.clear();
  corpAlignmentCache.clear();
  metaSocialCache.clear();
  rolesCache.clear();
  techhubCache.clear();
  diplomacyCache.clear();
  progressionCache.clear();
  smugglingCache.clear();
  itemsCache.clear();
  npcCache.clear();
  captureCache.clear();
  bountyCache.clear();
  planetCache.clear();
  cache.clear();
  shipCache.clear();
  xpMultiplierCache.clear();
  ordnanceCache.clear();
  limpetCache.clear();
}

const ordnanceCache = new Map<string, { catalog: OrdnanceCatalog; expiresAt: number }>();

export async function getOrdnanceCatalog(db: Db, galaxyId: string, now = new Date()): Promise<OrdnanceCatalog> {
  const cached = ordnanceCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.catalog;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(
        inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]),
        eq(gameConfig.key, "ordnance"),
        eq(gameConfig.active, true)
      )
    );
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  if (!value) throw new ConfigError("ordnance config missing — run seedOrdnanceCatalog");
  const catalog = value as OrdnanceCatalog;
  const errors = validateOrdnanceCatalog(catalog);
  if (errors.length > 0) throw new ConfigError(`ordnance catalog invalid:\n${errors.join("\n")}`);
  ordnanceCache.set(galaxyId, { catalog, expiresAt: now.getTime() + CACHE_TTL_MS });
  return catalog;
}

const limpetCache = new Map<string, { config: LimpetConfig; expiresAt: number }>();

/**
 * Limpet tracker config (`limpets`) — falls back to the shipped defaults
 * when unseeded (live galaxies predate the row); overrides validate hard.
 */
export async function getLimpetConfig(db: Db, galaxyId: string, now = new Date()): Promise<LimpetConfig> {
  const cached = limpetCache.get(galaxyId);
  if (cached && cached.expiresAt > now.getTime()) return cached.config;
  const rows = await db
    .select({ scope: gameConfig.scope, value: gameConfig.value })
    .from(gameConfig)
    .where(
      and(inArray(gameConfig.scope, ["global", `galaxy:${galaxyId}`]), eq(gameConfig.key, "limpets"), eq(gameConfig.active, true))
    );
  const value = rows.find((r) => r.scope !== "global")?.value ?? rows[0]?.value;
  const config = value ? (value as LimpetConfig) : DEFAULT_LIMPET_CONFIG;
  const errors = validateLimpetConfig(config);
  if (errors.length > 0) throw new ConfigError(`limpets config invalid:\n${errors.join("\n")}`);
  limpetCache.set(galaxyId, { config, expiresAt: now.getTime() + CACHE_TTL_MS });
  return config;
}

// ---------------------------------------------------------------------------
// S1.7 — config hot-reload. Writes are versioned (history preserved, one
// active row per scope+key) and broadcast on pg_notify('bbs_config'); every
// service LISTENs and drops its TTL caches instantly, so a tuning change
// reaches all instances in NOTIFY latency instead of up to 60s.
// ---------------------------------------------------------------------------

export const CONFIG_CHANNEL = "bbs_config";

/** What a `turn_costs` write did to live captains (#337). Zero for any no-op write. */
export interface TurnRegimeSwitchSummary {
  galaxies: number;
  players: number;
}

function resolveTurnCosts(value: unknown): TurnCostsConfig {
  return value ? mergeStoredTurnCostsConfig(value as Partial<TurnCostsConfig>) : DEFAULT_TURN_COSTS_CONFIG;
}

/**
 * THE regime switch (#337): runs inside the `turn_costs` config write's own
 * transaction, so the config row and every live captain's tank move
 * together or not at all. Entering "accrue" applies the switch-day rule
 * (cap := config cap, tank := max(owed, one grant)); leaving or reshaping it
 * re-baselines caps; a cost-only edit or reset→reset touches nobody. Scope
 * is honoured exactly like the loader: a galaxy row hits that galaxy; a
 * global row hits every non-archived galaxy WITHOUT its own override.
 */
async function applyTurnRegimeSwitch(
  tx: Db,
  input: { scope: string; previous: unknown; next: unknown; now: Date }
): Promise<TurnRegimeSwitchSummary> {
  const next = resolveTurnCosts(input.next);
  const summary: TurnRegimeSwitchSummary = { galaxies: 0, players: 0 };
  // An invalid value is the caller's to reject (admin.config.set validates
  // first); never migrate captains toward a config the loader will refuse.
  if (validateTurnCostsConfig(next).length > 0) return summary;

  let targets: Array<{ galaxyId: string; before: TurnCostsConfig }> = [];
  if (input.scope.startsWith("galaxy:")) {
    let previous = input.previous;
    if (previous === undefined) {
      // First override for this galaxy: the global row was in force.
      const [globalRow] = await tx
        .select({ value: gameConfig.value })
        .from(gameConfig)
        .where(and(eq(gameConfig.scope, "global"), eq(gameConfig.key, "turn_costs"), eq(gameConfig.active, true)));
      previous = globalRow?.value;
    }
    targets = [{ galaxyId: input.scope.slice("galaxy:".length), before: resolveTurnCosts(previous) }];
  } else if (input.scope === "global") {
    const before = resolveTurnCosts(input.previous);
    const overrides = await tx
      .select({ scope: gameConfig.scope })
      .from(gameConfig)
      .where(and(eq(gameConfig.key, "turn_costs"), eq(gameConfig.active, true), like(gameConfig.scope, "galaxy:%")));
    const overridden = new Set(overrides.map((r) => r.scope.slice("galaxy:".length)));
    const live = await tx.select({ id: galaxies.id }).from(galaxies).where(ne(galaxies.status, "archived"));
    targets = live.filter((g) => !overridden.has(g.id)).map((g) => ({ galaxyId: g.id, before }));
  }

  for (const { galaxyId, before } of targets) {
    const plan = planTurnRegimeSwitch(before, next);
    if (plan.kind === "none") continue;
    const roster = await tx
      .select({ id: players.id, turns: players.turns, maxTurns: players.maxTurns, lastTurnReset: players.lastTurnReset })
      .from(players)
      .where(and(eq(players.galaxyId, galaxyId), isNull(players.leftAt)))
      .for("update");
    for (const row of roster) {
      await tx.update(players).set(migrateTurnTank(before, plan, row, input.now)).where(eq(players.id, row.id));
    }
    summary.galaxies += 1;
    summary.players += roster.length;
  }
  return summary;
}

/**
 * Versioned config write + broadcast. Callers audit-log separately (admin
 * guardrail). A `turn_costs` write also runs the turn-regime switch in the
 * same transaction (#337) and reports what it moved.
 */
export async function setGameConfig(
  db: Db,
  input: { scope: string; key: string; value: unknown; updatedBy: string; changeNote?: string; now?: Date }
): Promise<{ version: number; turnRegimeSwitch?: TurnRegimeSwitchSummary }> {
  const result = await db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(gameConfig)
      .where(and(eq(gameConfig.scope, input.scope), eq(gameConfig.key, input.key), eq(gameConfig.active, true)))
      .for("update");
    if (current) {
      await tx.update(gameConfig).set({ active: false }).where(eq(gameConfig.id, current.id));
    }
    const version = (current?.version ?? 0) + 1;
    await tx.insert(gameConfig).values({
      scope: input.scope,
      key: input.key,
      version,
      value: input.value,
      active: true,
      updatedBy: input.updatedBy,
      changeNote: input.changeNote ?? null,
    });
    const turnRegimeSwitch =
      input.key === "turn_costs"
        ? await applyTurnRegimeSwitch(tx as unknown as Db, {
            scope: input.scope,
            previous: current?.value,
            next: input.value,
            now: input.now ?? new Date(),
          })
        : undefined;
    await tx.execute(dsql`select pg_notify(${CONFIG_CHANNEL}, ${JSON.stringify({ scope: input.scope, key: input.key, version })})`);
    return turnRegimeSwitch ? { version, turnRegimeSwitch } : { version };
  });
  // Read-your-writes for THIS process: pg_notify covers other processes, but
  // only at COMMIT and only if a listener is attached — a writer with none
  // (a job, a test, season creation) would never see its own write inside
  // the TTL. The clear sits AFTER the transaction resolves, never inside it:
  // under READ COMMITTED, a concurrent same-process reader racing a mid-tx
  // clear would SELECT the pre-commit state and re-cache the OLD row for a
  // full TTL, silently undoing the guarantee (2026-08-16 review). pg_notify
  // has the same at-commit semantics, so the two invalidation paths agree.
  clearConfigCache();
  return result;
}

/**
 * Write THE season XP dial (galaxies.config.xpMultiplier, #334). The value
 * lives on the galaxy row, not game_config, so it is not versioned — the
 * caller's audit_log row is its history. It rides the SAME invalidation as
 * setGameConfig: pg_notify('bbs_config') at commit (every game/worker
 * listener drops its caches, xpMultiplierCache included) plus a local clear
 * after the tx resolves for read-your-writes in this process. Only the one
 * key is touched (jsonb_set), so sibling galaxy config keys are untouched.
 * Returns the previously STORED value (null when the key was absent = 1×).
 */
export async function setGalaxyXpMultiplier(
  db: Db,
  input: { galaxyId: string; value: number }
): Promise<{ before: number | null; after: number } | null> {
  const result = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ config: galaxies.config })
      .from(galaxies)
      .where(eq(galaxies.id, input.galaxyId))
      .for("update");
    if (!row) return null;
    const raw = (row.config as { xpMultiplier?: unknown } | null)?.xpMultiplier;
    const before = raw === undefined || raw === null || !Number.isFinite(Number(raw)) ? null : Number(raw);
    await tx
      .update(galaxies)
      .set({ config: dsql`jsonb_set(coalesce(${galaxies.config}, '{}'::jsonb), '{xpMultiplier}', to_jsonb(${input.value}::numeric))` })
      .where(eq(galaxies.id, input.galaxyId));
    await tx.execute(
      dsql`select pg_notify(${CONFIG_CHANNEL}, ${JSON.stringify({ scope: `galaxy:${input.galaxyId}`, key: "xpMultiplier", version: 0 })})`
    );
    return { before, after: input.value };
  });
  clearConfigCache(); // after commit — see setGameConfig for why never inside the tx
  return result;
}

/** LISTEN for config changes and drop the caches. Returns an async stop fn. */
export function startConfigListener(
  databaseUrl: string,
  opts: {
    onReload?: (change: { scope: string; key: string; version: number }) => void;
    onError?: (err: unknown) => void;
    /** Cloud SQL unix-socket dir (DB_SOCKET_PATH) — overrides the URL's TCP host. */
    socketPath?: string;
  } = {}
): () => Promise<void> {
  const connection = postgres(databaseUrl, {
    max: 1,
    onnotice: () => {},
    ...(opts.socketPath ? { host: opts.socketPath } : {}),
  });
  void connection
    .listen(CONFIG_CHANNEL, (message) => {
      clearConfigCache();
      try {
        opts.onReload?.(JSON.parse(message));
      } catch {
        /* envelope only — reload already happened */
      }
    })
    .catch((err) => opts.onError?.(err));
  return async () => {
    await connection.end();
  };
}
