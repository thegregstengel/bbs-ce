/**
 * Identity rules — display-name/handle validation and the starter loadout.
 * Faithful port of v1 `utils/responses.ts` validateDisplayName/normalizeDisplayName
 * (3–20 chars, letters/numbers/spaces) and `createStarterShipForPlayer`
 * (enhancedSeasonManagerV2). Profanity screening stays a rename-time concern
 * (v1 parity) and ports with the profile module.
 */

export const HANDLE_MIN_LENGTH = 3;
export const HANDLE_MAX_LENGTH = 20;
/**
 * Captain search (hail search) query cap — handles are ≤ HANDLE_MAX_LENGTH,
 * so nothing longer can match a prefix. The client caps its input here; the
 * server answers longer queries with "no captain" instead of a 400 (#496).
 */
export const CAPTAIN_SEARCH_MAX_LENGTH = 24;
const HANDLE_PATTERN = /^[a-zA-Z0-9 ]+$/;

export type HandleValidation = { ok: true; handle: string } | { ok: false; reason: string };

/**
 * Validate a proposed display name / handle and return the canonical form
 * (trimmed, internal whitespace collapsed — so `lower(handle)` in the DB is
 * exactly v1's `displayNameLower` uniqueness key).
 */
export function validateHandle(
  raw: string,
  bounds: { min: number; max: number; label: string } = { min: HANDLE_MIN_LENGTH, max: HANDLE_MAX_LENGTH, label: "Display name" }
): HandleValidation {
  const trimmed = raw.trim();
  // Character rules run BEFORE space-collapsing (v1 parity: tabs etc. reject,
  // they don't silently become spaces).
  if (trimmed.length > 0 && !HANDLE_PATTERN.test(trimmed)) {
    return { ok: false, reason: `${bounds.label} may only contain letters, numbers, and spaces` };
  }
  const handle = trimmed.replace(/ {2,}/g, " ");
  if (handle.length < bounds.min || handle.length > bounds.max) {
    return { ok: false, reason: `${bounds.label} must be ${bounds.min}-${bounds.max} characters` };
  }
  return { ok: true, handle };
}

/** v1 validateEntityName bounds (ship/planet names): 3-30 chars. */
export const ENTITY_NAME_BOUNDS = { min: 3, max: 30, label: "Name" } as const;

/** Case/whitespace-insensitive form used for uniqueness checks (v1 displayNameLower, #1173). */
export function normalizeHandle(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Shortest query worth a roster scan. Handles are >= HANDLE_MIN_LENGTH (3),
 * so 2 is the smallest query that can be meaningfully selective; below it a
 * substring match returns essentially the whole roster.
 */
export const HANDLE_SEARCH_MIN_LENGTH = 2;

/**
 * THE captain-handle search pattern — one copy for every search surface
 * (`player.search`, `utilities.search`, `admin.players.find`).
 *
 * SUBSTRING, not prefix (gap #33). v1 searched in memory with
 * `name.toLowerCase().includes(q)` (`functions/src/player/searchV1.ts`); the
 * pg port turned that into `ilike 'q%'`, so "smug" stopped finding "The
 * Smuggler" — and since a handle may contain spaces, prefix-only search is
 * unusable for exactly the names players pick.
 *
 * BOTH LIKE metacharacters are escaped, not just `%`: the shipped code
 * stripped `%` and left `_` alone, so a query of `a_c` silently matched
 * `abc`. The escape character is the backslash, which is what LIKE/ILIKE
 * assume when no explicit ESCAPE clause is given.
 *
 * Returns null when the query is too short — callers return an empty result
 * rather than scanning.
 */
export function handleSearchPattern(raw: string): string | null {
  const query = raw.trim();
  if (query.length < HANDLE_SEARCH_MIN_LENGTH) return null;
  return `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** The season-join starter loadout (v1: starter_scout, 20 holds / 15 shields, sector 0; hull spec §2.1: 40 hull). */
export const STARTER_SHIP = {
  classKey: "starter_scout",
  name: "SS Starter",
  holds: 20,
  shields: 15,
  fighters: 0,
  torps: 0,
  hull: 40,
} as const;

/** Players enter at the galaxy core (v1: `{galaxyId}-sector-0`, Federation Core). */
export const STARTING_SECTOR = 0;
