/**
 * Resource semantics — combat stat weights and commodity typing.
 * Ported from v1 `types/resourceTypes.ts` (the single-source-of-truth file
 * that was hand-mirrored into the app; in BBS2 there is exactly one copy).
 * Commodities are open strings (designed-for-N — the catalog lives in
 * game_config); the three launch commodities get named constants.
 */

/** Combat stats and their attack/defense weights (v1 values, TUNE-ported). */
export const COMBAT_STAT_CONFIG = {
  fighters: { attackWeight: 2.0, defenseWeight: 1.0 },
  shields: { attackWeight: 0, defenseWeight: 3.0 },
  torps: { attackWeight: 5.0, defenseWeight: 0 },
} as const;

export type CombatStat = keyof typeof COMBAT_STAT_CONFIG;
export const COMBAT_STATS = Object.keys(COMBAT_STAT_CONFIG) as CombatStat[];

/** Commodity ids are catalog rows; these are the launch three. */
export type Commodity = string;
export const LAUNCH_COMMODITIES = ["fuel", "organics", "equipment"] as const;

/** Canonical region vocabulary — matches the DB enum exactly (design B1). */
export const REGIONS = ["fed_core", "fed_space", "inner", "middle", "outer", "outer_rim"] as const;
export type Region = (typeof REGIONS)[number];

export type FactionAlignment = "federation" | "pirate" | "neutral";
