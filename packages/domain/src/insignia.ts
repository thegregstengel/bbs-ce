/**
 * Season insignia: earn-only, season-scoped cosmetics.
 *
 * A NEW prestige category, deliberately OPPOSITE to the cross-season cosmetic
 * titles doctrine: insignia are stored per-galaxy and BURN with the season.
 * They are earned ONLY via events/goals/streaks/named-NPC kills — never
 * purchasable, never admin-shop stock. "The skin is wherever other players
 * read your name": each insignia occupies a render SLOT on a public surface.
 *
 * THE ONE EXCEPTION (founder tier, 2026-08-18): a def flagged `permanent`
 * lives on the user-level honor roll (user_awards) and is re-minted into
 * player_insignia at every season join, so it is carried forever. It is
 * bestowed ONLY by the founder through the console desk — no earn path, no
 * event path — and it stays strictly cosmetic (the fairness contract in
 * prestige.ts covers it: no read site may ever feed it into a mechanic).
 *
 * One copy: this registry is the only place insignia keys/slots/labels live.
 * The db rows (player_insignia) carry the RESOLVED label (dynamic insignia
 * like the Bane mint their label at grant time), so render paths never need
 * the registry — but grants always validate against it.
 */

export const INSIGNIA_SLOTS = [
  "shipPrefix",
  "epithet",
  "sectorName",
  "beaconMark",
  "fanfare",
  "postTitle",
] as const;
export type InsigniaSlot = (typeof INSIGNIA_SLOTS)[number];

/** `legend` (#377): minted for reaching Legend 40 (legend.ts `cosmetic.legend40`). */
export const INSIGNIA_GRANT_SOURCES = ["goal", "event", "kill", "admin", "legend"] as const;
export type InsigniaGrantSource = (typeof INSIGNIA_GRANT_SOURCES)[number];

export interface InsigniaDef {
  /** Stable registry key. Dynamic families mint rows keyed `<key>:<suffix>`. */
  key: string;
  slot: InsigniaSlot;
  /**
   * Display label. Dynamic insignia (npc_bane) resolve theirs at mint time —
   * the registry label is the FAMILY label shown in catalogs/console.
   */
  label: string;
  /** Glyph for mark-type slots (beaconMark). */
  glyph?: string;
  /** How it's earned — doc copy for the registry/console/profile. */
  earnedBy: string;
  /** Label resolves per-grant (e.g. "Redmaw's Bane"); row keys carry a suffix. */
  dynamic?: boolean;
  /**
   * Founder tier: lives on the user-level honor roll and re-mints at every
   * season join (carried forever). Console-desk grants ONLY.
   */
  permanent?: boolean;
}

/** The seed registry (launch set). */
export const INSIGNIA_REGISTRY: InsigniaDef[] = [
  {
    key: "void_scarred",
    slot: "shipPrefix",
    label: "Void-Scarred",
    earnedBy: "Survive a combat — win or loss — that ends with your hull below 10% of max.",
  },
  {
    key: "npc_bane",
    slot: "shipPrefix",
    label: "…'s Bane",
    earnedBy: "Kill a named NPC — first killer only, one per named NPC per season. Minted at the kill as “«Name»'s Bane”.",
    dynamic: true,
  },
  {
    key: "kessel_runner",
    slot: "epithet",
    label: "the Kessel Runner",
    earnedBy: "Claim the GOLD tier of the explorer goal.",
  },
  {
    key: "merchant_prince",
    slot: "epithet",
    label: "Merchant Prince",
    earnedBy: "Claim the GOLD tier of the trader goal.",
  },
  {
    key: "dread_captain",
    slot: "epithet",
    label: "Dread Captain",
    earnedBy: "Claim the GOLD tier of the fighter goal.",
  },
  {
    key: "shadow_broker",
    slot: "epithet",
    label: "Shadow Broker",
    earnedBy: "Claim the GOLD tier of the smuggler goal.",
  },
  {
    key: "hull_whisperer",
    slot: "shipPrefix",
    label: "Hull Whisperer",
    earnedBy: "Bestowed by the GM desk on players whose bug reports shaped the season — the galaxy's hulls whisper their thanks.",
  },
  {
    key: "cartographers_mark",
    slot: "sectorName",
    label: "Cartographer's Mark",
    earnedBy: "Granted via the GM events desk or admin. Spend it to name ONE sector you have visited — consumed on use.",
  },
  {
    key: "corsair_sigil",
    slot: "beaconMark",
    label: "Corsair Sigil",
    glyph: "☠",
    earnedBy: "GM-event exclusive — granted only via the events desk. Your beacons carry the sigil.",
  },
  {
    key: "honored_arrival",
    slot: "fanfare",
    label: "Honored Arrival",
    earnedBy: "GM-event exclusive. Starport docks post a public feed line announcing your arrival.",
  },
  {
    key: "imperial_charter",
    slot: "postTitle",
    label: "Imperial Charter",
    earnedBy: "GM-event exclusive. Your trading post renders under Imperial Charter.",
  },
  {
    key: "legend_ascendant",
    slot: "epithet",
    label: "the Ascendant",
    earnedBy: "Reach Legend 40 — 40 Legend ranks past the level cap in one season. Minted automatically; burns with the season.",
  },
  {
    key: "vanguardian",
    slot: "epithet",
    label: "Vanguardian",
    earnedBy:
      "Bestowed personally by the founder on the vanguard — the early captains whose bug hunts and helping hands shaped the galaxy. Carried across every season, forever.",
    permanent: true,
  },
];

/** Founder-tier keys (user-level honor roll; re-minted at every join). */
export const PERMANENT_INSIGNIA_KEYS: string[] = INSIGNIA_REGISTRY.filter((d) => d.permanent).map((d) => d.key);

/** Is this (family of a) row key a founder-tier permanent insignia? */
export function isPermanentInsignia(rowKey: string): boolean {
  return insigniaDefFor(rowKey)?.permanent === true;
}

/**
 * Family key of a (possibly dynamic) row key: "npc_bane:<npcId>" → "npc_bane".
 */
export function insigniaFamilyOf(rowKey: string): string {
  const colon = rowKey.indexOf(":");
  return colon === -1 ? rowKey : rowKey.slice(0, colon);
}

/** Registry def for a row key (dynamic keys resolve via their family). */
export function insigniaDefFor(rowKey: string): InsigniaDef | undefined {
  return INSIGNIA_REGISTRY.find((d) => d.key === insigniaFamilyOf(rowKey));
}

/** Row key + resolved label for a named-NPC Bane mint. */
export function baneInsigniaFor(npc: { id: string; name: string }): { key: string; label: string } {
  return { key: `npc_bane:${npc.id}`, label: `${npc.name}'s Bane` };
}

/**
 * GOLD-tier goal → epithet mapping (the 4 role-flavored goals of
 * DEFAULT_GOALS_CATALOG, by their stable catalog ids).
 */
export const GOAL_GOLD_INSIGNIA: Record<string, string> = {
  wayfarer: "kessel_runner", // explorer
  "trade-legs": "merchant_prince", // trader
  duelist: "dread_captain", // fighter
  "smuggler-runs": "shadow_broker", // smuggler
};

/**
 * Void-Scarred trigger — survive a combat (win OR loss) ending below 10% of
 * max hull. Strictly below, and the ship must have survived (hull > 0).
 */
export const VOID_SCARRED_HULL_FRACTION = 0.1;
export function qualifiesVoidScarred(hull: number, maxHull: number): boolean {
  return hull > 0 && maxHull > 0 && hull < maxHull * VOID_SCARRED_HULL_FRACTION;
}

// ---------------------------------------------------------------------------
// Render helpers — THE one format for decorated names (presence, recaps, feed)
// ---------------------------------------------------------------------------

/** The slots render paths care about when decorating a name line. */
export interface HeldInsignia {
  shipPrefix?: string | null;
  epithet?: string | null;
}

/** `«handle», «epithet»` — the one epithet format, everywhere a handle shows. */
export function decorateHandle(handle: string, insignia: HeldInsignia | null | undefined): string {
  return insignia?.epithet ? `${handle}, ${insignia.epithet}` : handle;
}

/** `⚔ «prefix» «shipName»` — the one ship-prefix format for ship lines. */
export function decorateShipName(shipName: string, insignia: HeldInsignia | null | undefined): string {
  return insignia?.shipPrefix ? `⚔ ${insignia.shipPrefix} ${shipName}` : shipName;
}

// ---------------------------------------------------------------------------
// Sector naming (the map flex) — validation is DOMAIN, spending is the repo's
// ---------------------------------------------------------------------------

export const SECTOR_NAME_MIN_LENGTH = 3;
export const SECTOR_NAME_MAX_LENGTH = 24;
/** Planet rename (v2.0.7) — same gate, the legacy 30-char ceiling. */
export const PLANET_NAME_MIN_LENGTH = 3;
export const PLANET_NAME_MAX_LENGTH = 30;
/** Handle-like charset, plus apostrophe/hyphen for names like "Vega's Folly". */
const SECTOR_NAME_PATTERN = /^[a-zA-Z0-9 '\-]+$/;

export type SectorNameValidation = { ok: true; name: string } | { ok: false; reason: string };

/**
 * THE profanity/shape gate for player-bestowed names (ONE copy — sector
 * naming and planet renames both run through it). Clear rejections:
 * length bounds, handle-like charset, injected blocklist (config-editable —
 * pass the deployment's denylist, default DEFAULT_PROFANITY_DENYLIST).
 */
function validatePlayerName(
  kind: string,
  raw: string,
  denylist: string[],
  minLength: number,
  maxLength: number
): SectorNameValidation {
  const trimmed = raw.trim();
  if (trimmed.length > 0 && !SECTOR_NAME_PATTERN.test(trimmed)) {
    return { ok: false, reason: `${kind} names may only contain letters, numbers, spaces, apostrophes, and hyphens` };
  }
  const name = trimmed.replace(/ {2,}/g, " ");
  if (name.length < minLength || name.length > maxLength) {
    return { ok: false, reason: `${kind} names must be ${minLength}-${maxLength} characters` };
  }
  const lowered = name.toLowerCase();
  if (denylist.some((word) => word.length > 0 && lowered.includes(word.toLowerCase()))) {
    return { ok: false, reason: `That ${kind.toLowerCase()} name is not fit for the star charts` };
  }
  return { ok: true, name };
}

/** PROFANITY GATE + shape rules for a player sector name. */
export function validateSectorName(raw: string, denylist: string[]): SectorNameValidation {
  return validatePlayerName("Sector", raw, denylist, SECTOR_NAME_MIN_LENGTH, SECTOR_NAME_MAX_LENGTH);
}

/** PROFANITY GATE + shape rules for a planet rename (owner-only flex). */
export function validatePlanetName(raw: string, denylist: string[]): SectorNameValidation {
  return validatePlayerName("Planet", raw, denylist, PLANET_NAME_MIN_LENGTH, PLANET_NAME_MAX_LENGTH);
}
