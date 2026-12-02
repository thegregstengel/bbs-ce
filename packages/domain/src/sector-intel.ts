/**
 * Sector intel — the bounty hunter's toolkit (#373 last-seen, #374 port
 * informants, #414 sensor-buoy tattletales). PURE: clocks are passed in.
 *
 * Doctrine (synthesis tension 2): secrecy is the default, intel is BOUGHT.
 * Every source here reports SHIPS ENTERING a sector — never planets (#338):
 * a sighting is written at ship arrival, and a buoy/informant only ever names
 * the sector its owner already chose to watch.
 *
 * Cloaks: a ship that departed cloaked is invisible to every source here
 * unless the RECEIVING captain's sensors see through cloaks — THE one rule,
 * `seesThroughCloaks` (items.ts). Nothing in this file re-derives it; callers
 * hand in the boolean that rule produced.
 */

/** The ordnance catalog key of the deployable that tattles (catalog row, not a copy of it). */
export const SENSOR_BUOY_KIND = "sensor_buoys";

export interface InformantConfig {
  /** Credits per hour for an informant watching for ONE named captain. */
  costPerHour: number;
  /** "Tell me about anyone" costs this multiple of the named rate. */
  anyoneMultiplier: number;
  minHours: number;
  maxHours: number;
  /** Live informants a captain may keep on the payroll at once (galaxy-wide). */
  maxActivePerPlayer: number;
}

export interface IntelConfig {
  /**
   * Alert spam gate: one alert per (watcher, sector, entrant) per this many
   * minutes, across buoys AND informants — a captain pacing in and out of a
   * watched sector buzzes its owner once, not once per hop.
   */
  alertCooldownMinutes: number;
  informant: InformantConfig;
}

export const DEFAULT_INTEL_CONFIG: IntelConfig = {
  alertCooldownMinutes: 30,
  informant: {
    costPerHour: 300,
    anyoneMultiplier: 2,
    minHours: 1,
    maxHours: 24,
    maxActivePerPlayer: 3,
  },
};

/** Defaults-fallback: stored rows are partial; nested block merges field-by-field. */
export function mergeStoredIntelConfig(stored: Partial<IntelConfig> | null | undefined): IntelConfig {
  const s = (stored ?? {}) as Partial<IntelConfig>;
  return {
    ...DEFAULT_INTEL_CONFIG,
    ...s,
    informant: { ...DEFAULT_INTEL_CONFIG.informant, ...(s.informant && typeof s.informant === "object" ? s.informant : {}) },
  };
}

export function validateIntelConfig(config: IntelConfig): string[] {
  const errors: string[] = [];
  const posInt = (v: unknown) => Number.isInteger(v) && (v as number) > 0;
  if (!posInt(config.alertCooldownMinutes)) errors.push("intel: alertCooldownMinutes must be a positive integer");
  const inf = config.informant;
  if (!inf || typeof inf !== "object") {
    errors.push("intel: informant must be an object");
    return errors;
  }
  if (!Number.isInteger(inf.costPerHour) || inf.costPerHour < 0) errors.push("intel: informant.costPerHour must be a non-negative integer");
  if (!(typeof inf.anyoneMultiplier === "number" && inf.anyoneMultiplier >= 1)) errors.push("intel: informant.anyoneMultiplier must be >= 1");
  if (!posInt(inf.minHours)) errors.push("intel: informant.minHours must be a positive integer");
  if (!posInt(inf.maxHours)) errors.push("intel: informant.maxHours must be a positive integer");
  if (posInt(inf.minHours) && posInt(inf.maxHours) && inf.minHours > inf.maxHours) errors.push("intel: informant.minHours must not exceed maxHours");
  if (!posInt(inf.maxActivePerPlayer)) errors.push("intel: informant.maxActivePerPlayer must be a positive integer");
  return errors;
}

/** Whole-credit price of an informant for `hours` (named target vs anyone). */
export function informantCost(config: InformantConfig, hours: number, named: boolean): number {
  const base = config.costPerHour * hours;
  return named ? base : Math.ceil(base * config.anyoneMultiplier);
}

export function informantHoursValid(config: InformantConfig, hours: number): boolean {
  return Number.isInteger(hours) && hours >= config.minHours && hours <= config.maxHours;
}

// ---------------------------------------------------------------------------
// Who gets told
// ---------------------------------------------------------------------------

export interface WatchMatchInput {
  ownerPlayerId: string;
  ownerCorpId: string | null;
  entrantPlayerId: string;
  entrantCorpId: string | null;
  /** Informant watching for one captain; null = anyone (buoys always anyone). */
  namedTargetPlayerId: string | null;
  /** The entrant departed cloaked. */
  entrantCloaked: boolean;
  /** `seesThroughCloaks` for the OWNER's active ship — computed by the caller. */
  ownerSeesCloaks: boolean;
}

/**
 * Does this watch report this entrant? Never yourself. A named watch reports
 * only its mark (corp-mate or not — you asked). An "anyone" watch skips your
 * own corp's traffic: friendly ships coming and going are noise, not intel.
 * A cloaked entrant slips past unless the owner's sensors see through cloaks.
 */
export function watchReportsEntrant(input: WatchMatchInput): boolean {
  if (input.entrantPlayerId === input.ownerPlayerId) return false;
  if (input.entrantCloaked && !input.ownerSeesCloaks) return false;
  if (input.namedTargetPlayerId !== null) return input.namedTargetPlayerId === input.entrantPlayerId;
  if (input.ownerCorpId !== null && input.ownerCorpId === input.entrantCorpId) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Last seen (#373)
// ---------------------------------------------------------------------------

/** Age buckets the wanted board shows — never a timestamp (a hunter gets a trail, not a feed). */
export const LAST_SEEN_AGES = ["under_1h", "under_6h", "under_24h", "under_3d"] as const;
export type LastSeenAge = (typeof LAST_SEEN_AGES)[number];

const HOUR_MS = 3_600_000;
const AGE_LIMITS: Array<[LastSeenAge, number]> = [
  ["under_1h", HOUR_MS],
  ["under_6h", 6 * HOUR_MS],
  ["under_24h", 24 * HOUR_MS],
  ["under_3d", 72 * HOUR_MS],
];

/** Bucket a sighting's age; null = the trail has gone cold (older than 3 days). */
export function lastSeenAge(seenAt: Date, now: Date): LastSeenAge | null {
  const age = Math.max(0, now.getTime() - seenAt.getTime());
  for (const [bucket, limit] of AGE_LIMITS) if (age < limit) return bucket;
  return null;
}

export interface Sighting {
  sectorNumber: number;
  at: Date;
}

/**
 * The sighting a viewer is entitled to: the latest OPEN arrival, or — for a
 * viewer whose sensors see through cloaks — whichever of the open and the
 * cloaked arrival is newer.
 */
export function visibleSighting(open: Sighting | null, cloaked: Sighting | null, viewerSeesCloaks: boolean): Sighting | null {
  if (!viewerSeesCloaks || !cloaked) return open;
  if (!open) return cloaked;
  return cloaked.at > open.at ? cloaked : open;
}

/**
 * #500: a sighting's SECTOR goes on the wanted board only once it is this
 * old — a hunter follows a trail, never a live feed. Younger sightings say
 * "seen recently" and nothing more.
 */
export const LAST_SEEN_SECTOR_DELAY_MS = HOUR_MS;

/**
 * What the wanted board may say about a captain (#373 + #500): the newest
 * sighting this viewer is entitled to that is at least
 * {@link LAST_SEEN_SECTOR_DELAY_MS} old (its sector is publishable), and
 * whether there is a newer one still under the delay (`seenRecently` — no
 * sector). The cloak rule is {@link visibleSighting}'s, applied to both.
 */
export function boardSighting(
  open: Sighting | null,
  cloaked: Sighting | null,
  viewerSeesCloaks: boolean,
  now: Date
): { published: Sighting | null; seenRecently: boolean } {
  const ripe = (s: Sighting | null) => (s && now.getTime() - s.at.getTime() >= LAST_SEEN_SECTOR_DELAY_MS ? s : null);
  const latest = visibleSighting(open, cloaked, viewerSeesCloaks);
  const published = visibleSighting(ripe(open), ripe(cloaked), viewerSeesCloaks);
  return { published, seenRecently: latest !== null && latest !== published };
}
