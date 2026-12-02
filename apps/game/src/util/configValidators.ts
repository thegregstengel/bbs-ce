/**
 * Write-time validation for `admin.config.set`.
 *
 * The console accepts a raw JSON blob for any config key and, until now, wrote
 * it straight to `game_config` unchecked. Every config loader in @bbs/jobs
 * throws `ConfigError` on an invalid row, and that throw surfaces on every
 * gameplay request that needs the config — so a bad paste was an outage with a
 * delayed fuse: it saved cleanly, then detonated on the next cache miss, in a
 * request path far from the person who caused it.
 *
 * This is the same failure shape CLAUDE.md records for `APP_CHECK_ENFORCE`
 * (2026-08-04), where a config value took prod down. The fix is the same:
 * fail at the moment of authoring, loudly, where it can be corrected.
 *
 * THE CARDINAL CONSTRAINT: a config already serving production must never
 * stop validating. A write validator stricter than the load path would start
 * rejecting re-saves of live, working rows. Safety here is BY CONSTRUCTION:
 *
 *  - Keys whose loader validates the stored row as-is register EXACTLY the
 *    loader's validator: anything the loader accepts, the write accepts.
 *  - Keys whose loader merges the stored row over defaults before validating
 *    (partial rows are legal in storage) merge the SAME way first, via the
 *    `mergeStored*` helpers the loaders themselves call (@bbs/jobs — one
 *    copy of the merge semantics).
 *  - Keys whose load-path validation is cross-key (market catalog, corp
 *    alignment's capture levy, smuggling economy) register only the subset
 *    of that validation determinable from the pasted key alone — see the
 *    per-key notes.
 *  - `maintenance` / `client_gate` / `push` are deliberately UNREGISTERED:
 *    their loaders normalize and never throw (a bad row degrades to the safe
 *    default by design), so there is no delayed fuse to defuse and ANY write
 *    check would be stricter than the load path.
 *
 * A validator that throws is converted to a blocking error: for every
 * registered key the same expression runs at load time, so a value that
 * throws here is a value the loader cannot read either.
 */
import {
  DEFAULT_MARKET_CATALOG,
  validateBountyConfig,
  mergeStoredBountyConfig,
  validateCaptureConfig,
  validateCorpAlignmentConfig,
  validateDefenseContractConfig,
  validateDiplomacyConfig,
  validateEventTemplateCatalog,
  validateFactionConfig,
  validateGoalsCatalog,
  validateHazardDamageConfig,
  validateItemsCatalog,
  mergeStoredItemsCatalog,
  mergeStoredLuxuryCatalog,
  validateLuxuryCatalog,
  type LuxuryCatalog,
  validateLimpetConfig,
  validateMarketCatalog,
  validateMercenariesConfig,
  validateMetaSocialConfig,
  validateNpcTables,
  validateOrdnanceCatalog,
  validatePlanetConfig,
  validateProgressionConfigForWrite,
  validateRolesConfig,
  validateSeasonConfig,
  validateSeasonScoringConfig,
  mergeStoredSeasonScoringConfig,
  type SeasonScoringConfig,
  validateShipCatalog,
  validateSignupConfig,
  mergeStoredSiteConfig,
  validateSiteConfig,
  type SiteConfig,
  validateSmugglingConfig,
  validateStreaksConfig,
  validateTechhubCatalog,
  validateTraderInteractionsConfig,
  validateIntelConfig,
  mergeStoredIntelConfig,
  validateBankConfig,
  mergeStoredBankConfig,
  mergeStoredHullEconomyConfig,
  validateHullEconomyConfig,
  type HullEconomyConfig,
  type BankConfig,
  validateTurnCostsConfig,
  type BountyConfig,
  type CaptureConfig,
  type CommodityRow,
  type ContrabandCatalog,
  type CorpAlignmentConfig,
  type DefenseContractConfig,
  type DiplomacyConfig,
  type EventTemplateCatalog,
  type FactionConfig,
  type GoalsCatalog,
  type HazardDamageConfig,
  type ItemsCatalog,
  type LimpetConfig,
  type MarketCatalog,
  type MercenariesConfig,
  type MetaSocialConfig,
  type NpcTablesConfig,
  type OrdnanceCatalog,
  type PlanetConfig,
  type PortArchetypeRow,
  type ProgressionConfig,
  type RolesConfig,
  type SeasonConfig,
  type ShipCatalog,
  type SignupConfig,
  type SmugglingConfig,
  type StreaksConfig,
  type TechhubCatalog,
  type TraderInteractionsConfig,
  type IntelConfig,
  type TurnCostsConfig,
} from "@bbs/domain";
import {
  mergeStoredCaptureConfig,
  mergeStoredCorpAlignmentConfig,
  mergeStoredFactionConfig,
  mergeStoredGoalsCatalog,
  mergeStoredMercenariesConfig,
  mergeStoredMetaSocialConfig,
  mergeStoredPlanetConfig,
  mergeStoredSeasonConfig,
  mergeStoredShipCatalog,
  mergeStoredSignupConfig,
  mergeStoredTraderInteractionsConfig,
  mergeStoredTurnCostsConfig,
} from "@bbs/jobs";

type Validator = (value: unknown) => string[];

/** Guard the cast: a non-object blob must fail as a shape error, not throw. */
function asObject(value: unknown, key: string): { ok: true } | { ok: false; errors: string[] } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, errors: [`${key}: expected a JSON object`] };
  }
  return { ok: true };
}

/** Same guard for keys stored as arrays (commodities, port_archetypes). */
function asArray(value: unknown, key: string): { ok: true } | { ok: false; errors: string[] } {
  if (!Array.isArray(value)) return { ok: false, errors: [`${key}: expected a JSON array`] };
  return { ok: true };
}

/**
 * Wrap a loader-identical validator: shape-guard the blob, then run exactly
 * the expression the loader runs on a stored row.
 */
function objectKey<T>(key: string, validate: (value: T) => string[]): Validator {
  return (value) => {
    const shape = asObject(value, key);
    if (!shape.ok) return shape.errors;
    return validate(value as T);
  };
}

const VALIDATORS: Record<string, Validator> = {
  // --- loader validates the stored row AS-IS (no merge) -------------------
  progression: objectKey<ProgressionConfig>("progression", validateProgressionConfigForWrite),
  npc_tables: objectKey<NpcTablesConfig>("npc_tables", validateNpcTables),
  diplomacy: objectKey<DiplomacyConfig>("diplomacy", validateDiplomacyConfig),
  techhub: objectKey<TechhubCatalog>("techhub", validateTechhubCatalog),
  ordnance: objectKey<OrdnanceCatalog>("ordnance", validateOrdnanceCatalog),
  limpets: objectKey<LimpetConfig>("limpets", validateLimpetConfig),
  roles: objectKey<RolesConfig>("roles", validateRolesConfig),
  hazard_damage: objectKey<HazardDamageConfig>("hazard_damage", validateHazardDamageConfig),
  defense_contracts: objectKey<DefenseContractConfig>("defense_contracts", validateDefenseContractConfig),
  streaks: objectKey<StreaksConfig>("streaks", validateStreaksConfig),
  event_templates: objectKey<EventTemplateCatalog>("event_templates", validateEventTemplateCatalog),
  // Loader also runs validateSmugglingEconomy (needs `contraband` + the live
  // market catalog); this is the pure subset — never stricter than load.
  smuggling_config: objectKey<SmugglingConfig>("smuggling_config", validateSmugglingConfig),

  // --- loader merges the stored row over defaults, then validates ---------
  // The merge helpers are THE loader's own (exported from @bbs/jobs), so a
  // partial paste is judged exactly as the loader will judge it.
  bounty_config: objectKey<Partial<BountyConfig>>("bounty_config", (v) => validateBountyConfig(mergeStoredBountyConfig(v))),
  turn_costs: objectKey<Partial<TurnCostsConfig>>("turn_costs", (v) => validateTurnCostsConfig(mergeStoredTurnCostsConfig(v))),
  ship_classes: objectKey<ShipCatalog>("ship_classes", (v) => validateShipCatalog(mergeStoredShipCatalog(v))),
  capture_config: objectKey<Partial<CaptureConfig>>("capture_config", (v) => validateCaptureConfig(mergeStoredCaptureConfig(v))),
  planet_config: objectKey<Partial<PlanetConfig>>("planet_config", (v) => validatePlanetConfig(mergeStoredPlanetConfig(v))),
  meta_social: objectKey<Partial<MetaSocialConfig>>("meta_social", (v) => validateMetaSocialConfig(mergeStoredMetaSocialConfig(v))),
  mercenaries: objectKey<Partial<MercenariesConfig>>("mercenaries", (v) => validateMercenariesConfig(mergeStoredMercenariesConfig(v))),
  trader_interactions: objectKey<Partial<TraderInteractionsConfig>>("trader_interactions", (v) =>
    validateTraderInteractionsConfig(mergeStoredTraderInteractionsConfig(v))
  ),
  // Merge helpers live in @bbs/domain (the loaders call the same ones).
  // items: #381 cloak tiers append to stored catalogs that predate them.
  items: objectKey<ItemsCatalog>("items", (v) => validateItemsCatalog(mergeStoredItemsCatalog(v))),
  luxury_catalog: objectKey<Partial<LuxuryCatalog>>("luxury_catalog", (v) => validateLuxuryCatalog(mergeStoredLuxuryCatalog(v))),
  intel: objectKey<Partial<IntelConfig>>("intel", (v) => validateIntelConfig(mergeStoredIntelConfig(v))),
  // #382 bonds + pool. Merge helper lives in @bbs/domain (the loader calls the same one).
  bank_config: objectKey<Partial<BankConfig>>("bank_config", (v) => validateBankConfig(mergeStoredBankConfig(v))),
  // W4 #395/#396: per-season hull economy (pinned at season creation; absent fields = legacy).
  hull_economy: objectKey<Partial<HullEconomyConfig>>("hull_economy", (v) => validateHullEconomyConfig(mergeStoredHullEconomyConfig(v))),
  factions: objectKey<Partial<FactionConfig>>("factions", (v) => validateFactionConfig(mergeStoredFactionConfig(v))),
  season: objectKey<Partial<SeasonConfig>>("season", (v) => validateSeasonConfig(mergeStoredSeasonConfig(v))),
  // #390 Dominion weights + the pinned next-season rule flags. Merge helper lives in @bbs/domain.
  season_scoring: objectKey<Partial<SeasonScoringConfig>>("season_scoring", (v) =>
    validateSeasonScoringConfig(mergeStoredSeasonScoringConfig(v))
  ),
  signup: objectKey<Partial<SignupConfig>>("signup", (v) => validateSignupConfig(mergeStoredSignupConfig(v))),
  // The BBS's own settings (self-hosted). Merge helper lives in @bbs/domain (the loader calls the same one).
  site: objectKey<Partial<SiteConfig>>("site", (v) => validateSiteConfig(mergeStoredSiteConfig(v))),
  goals: objectKey<GoalsCatalog>("goals", (v) => validateGoalsCatalog(mergeStoredGoalsCatalog(v))),
  // Load-path validation is validateCorpAlignmentConfig(merged, capture.
  // occupationLevyPp) — the levy floor needs THIS galaxy's capture config.
  // Passing 0 makes that one check vacuous (hostileLevyPp >= 0 is already
  // range-checked), leaving a strict subset of the load checks.
  corp_alignment: objectKey<Partial<CorpAlignmentConfig>>("corp_alignment", (v) =>
    validateCorpAlignmentConfig(mergeStoredCorpAlignmentConfig(v), 0)
  ),

  // --- market catalog: four keys validated JOINTLY at load ----------------
  // validateMarketCatalog judges the assembled {commodities, archetypes,
  // taxTable, tuning}. Per key we run THE SAME validator with the missing
  // parts held vacuous, which yields exactly the checks determinable from
  // the pasted key alone — never stricter than the joint load check.
  commodities: (value) => {
    const shape = asArray(value, "commodities");
    if (!shape.ok) return shape.errors;
    // Empty archetypes/taxTable make every cross-key check vacuously true;
    // the default tuning passes its own checks. What remains is the
    // per-commodity validation (volumePerUnit >= 1).
    return validateMarketCatalog({
      commodities: value as CommodityRow[],
      archetypes: [],
      taxTable: {},
      tuning: DEFAULT_MARKET_CATALOG.tuning,
    });
  },
  port_archetypes: (value) => {
    const shape = asArray(value, "port_archetypes");
    if (!shape.ok) return shape.errors;
    const archetypes = value as PortArchetypeRow[];
    // In any LOADABLE catalog every archetype's commodity key set equals the
    // catalog's commodity set exactly (missing → "missing commodity row",
    // extra → "unknown commodity"). So the union of the pasted archetypes'
    // keys IS the only commodity set this paste can ever load against —
    // synthesize it (and a matching tax table) and run the one validator.
    // Archetypes with differing key sets can never load; rejecting them here
    // is the load-path verdict, delivered early.
    const commodityKeys = new Set<string>();
    for (const a of archetypes) for (const k of Object.keys(a.commodities ?? {})) commodityKeys.add(k);
    const commodities: CommodityRow[] = [...commodityKeys].map((key) => ({ key, name: key, volumePerUnit: 1, tags: [] }));
    const taxTable = Object.fromEntries(archetypes.map((a) => [a.key, { rate: 0 }]));
    return validateMarketCatalog({ commodities, archetypes, taxTable, tuning: DEFAULT_MARKET_CATALOG.tuning });
  },
  market_tuning: (value) => {
    const shape = asObject(value, "market_tuning");
    if (!shape.ok) return shape.errors;
    // Empty counterparts skip every commodity/archetype/tax check; what runs
    // is exactly the load path's tuning validation.
    return validateMarketCatalog({
      commodities: [],
      archetypes: [],
      taxTable: {},
      tuning: value as MarketCatalog["tuning"],
    });
  },
  // tax_tables' only load-path checks are cross-key (bidirectional match
  // with the archetype set — unknowable from this paste alone). Shape-only.
  tax_tables: (value) => {
    const shape = asObject(value, "tax_tables");
    return shape.ok ? [] : shape.errors;
  },

  // --- contraband: load validation is validateSmugglingEconomy (needs the
  // smuggling config + live market catalog). Pure subset: the shape the
  // economy check dereferences unconditionally — anything failing here
  // throws or errors at load for ANY counterpart configs.
  contraband: (value) => {
    const shape = asObject(value, "contraband");
    if (!shape.ok) return shape.errors;
    const rows = (value as Partial<ContrabandCatalog>).rows;
    if (!Array.isArray(rows)) return ["contraband: rows must be an array"];
    const errors: string[] = [];
    rows.forEach((row, i) => {
      if (row === null || typeof row !== "object" || Array.isArray(row)) {
        errors.push(`contraband rows[${i}]: expected an object`);
        return;
      }
      if (typeof (row as { mapsTo?: unknown }).mapsTo !== "string") {
        errors.push(`contraband rows[${i}]: mapsTo must be a market commodity key (string)`);
      }
    });
    return errors;
  },
};

/** Registered keys, for tests and for the console's own error copy. */
export const VALIDATED_CONFIG_KEYS = Object.keys(VALIDATORS);

/**
 * Errors that should block a write. Empty array = allow (including for every
 * key with no validator registered).
 */
export function validateConfigForWrite(key: string, value: unknown): string[] {
  const validator = VALIDATORS[key];
  if (!validator) return [];
  try {
    return validator(value);
  } catch (err) {
    // A validator that throws on a malformed blob must not 500 the console —
    // that is the same "fails in the wrong place" problem one layer up.
    return [`${key}: could not be validated (${err instanceof Error ? err.message : String(err)})`];
  }
}
