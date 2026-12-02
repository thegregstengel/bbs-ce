/**
 * Consumable items — v1 blackmarket consumables + security personnel.
 * Inventory lives on the player row (jsonb); the catalog is config.
 */

export interface ItemRow {
  key: string;
  name: string;
  price: number;
  maxPerTxn: number;
  /** Port service required to buy (null = any trading port). */
  requiresService: string | null;
  /**
   * Ship-cloak TIER (#381): a device carrying this is a ship cloak that hides
   * you for exactly this many hours. Absent = not a tier device; the base
   * `ship_cloaking_device` has none and runs `shipCloakHours` (the season
   * knob). StarNav-4 reveal ({@link seesThroughCloaks}) counters every tier.
   */
  cloakHours?: number;
}

/**
 * Ship-cloak duration default: FIXED hours from activation, matching the
 * defense contract's shape (price/hours). Seasons retune it on the `items`
 * config key.
 */
export const DEFAULT_SHIP_CLOAK_HOURS = 2;

/** The base ship cloak — its window is the catalog's `shipCloakHours`. */
export const SHIP_CLOAK_ITEM_KEY = "ship_cloaking_device";

/**
 * Cloak duration tiers: 8h / 15k and 24h / 60k alongside the 2h / 2.5k base
 * device. Longer, never absolute: StarNav 4+ still sees through every tier.
 * The default catalog lists them and the items loader appends any a stored
 * catalog lacks, so existing galaxies receive the tiers automatically (a
 * stored row of the same key wins, so price/hours stay tunable).
 */
export const SHIP_CLOAK_TIER_ITEMS: readonly ItemRow[] = [
  { key: "ship_cloaking_device_8h", name: "Ship Cloaking Device (8h)", price: 15_000, maxPerTxn: 5, requiresService: "blackmarket", cloakHours: 8 },
  { key: "ship_cloaking_device_24h", name: "Ship Cloaking Device (24h)", price: 60_000, maxPerTxn: 5, requiresService: "blackmarket", cloakHours: 24 },
];

export interface ItemsCatalog {
  items: ItemRow[];
  /**
   * Ship-cloak duration in HOURS from activation (owner ruling 2026-08-04:
   * the cloak used to run "until the next 4h world boundary", so a captain
   * who cloaked at 03:59 got one minute). Optional on the wire — catalogs
   * stored before the knob existed fall back to DEFAULT_SHIP_CLOAK_HOURS.
   */
  shipCloakHours?: number;
}

export const DEFAULT_ITEMS_CATALOG: ItemsCatalog = {
  items: [
    // v1 BLACK_MARKET_CONSUMABLES
    { key: "goods_cloaking_device", name: "Goods Cloaking Device", price: 750, maxPerTxn: 10, requiresService: "blackmarket" },
    { key: "ship_cloaking_device", name: "Ship Cloaking Device", price: 2_500, maxPerTxn: 5, requiresService: "blackmarket" },
    ...SHIP_CLOAK_TIER_ITEMS.map((t) => ({ ...t })),
    // Personnel for planetary operations (v1 inventory.fighters/workers) —
    // hired where the recruitment service operates (the three starports).
    { key: "security_fighters", name: "Security Personnel", price: 100, maxPerTxn: 100, requiresService: "recruitment" },
    { key: "mining_workers", name: "Mining Workers", price: 300, maxPerTxn: 100, requiresService: "recruitment" },
    // Deployables use the buy-then-carry model:
    // bought where the `supplies` service operates (the three starports + agri
    // ports), carried in inventory, CONSUMED at deploy — deploying charges
    // nothing. These prices are THE price authority for deployables; the
    // ordnance catalog's cost field is legacy-ignored (see ordnance.ts).
    { key: "proximity_mine", name: "Proximity Mine", price: 250, maxPerTxn: 50, requiresService: "supplies" },
    { key: "limpet_tracker", name: "Limpet Tracker", price: 4_000, maxPerTxn: 10, requiresService: "supplies" },
    { key: "nav_beacon", name: "Navigation Beacon", price: 2_500, maxPerTxn: 5, requiresService: "supplies" },
    // Passive area-presence stacks (ordnance catalog §4) ride the same model.
    { key: "sentry_drone", name: "Sentry Drone", price: 1_500, maxPerTxn: 20, requiresService: "supplies" },
    { key: "turret", name: "Turret", price: 3_000, maxPerTxn: 8, requiresService: "supplies" },
    { key: "sensor_buoy", name: "Sensor Buoy", price: 800, maxPerTxn: 5, requiresService: "supplies" },
    { key: "cloak_field", name: "Cloak Field", price: 5_000, maxPerTxn: 2, requiresService: "supplies" },
  ],
  shipCloakHours: DEFAULT_SHIP_CLOAK_HOURS,
};

/**
 * Deployable → inventory-item key mapping (v1 model, restored 2026-07-15):
 * every deployable is BOUGHT at a starport Supply shop as an items-catalog
 * item and CONSUMED from inventory at deploy. Ordnance kinds map here;
 * unmapped (admin-added) kinds fall back to the kind itself as the item key.
 */
export const ORDNANCE_ITEM_KEYS: Record<string, string> = {
  mines: "proximity_mine",
  sentry_drones: "sentry_drone",
  turrets: "turret",
  sensor_buoys: "sensor_buoy",
  cloak_fields: "cloak_field",
};

/**
 * Items that are no longer SOLD (owner ruling 2026-11-12). The catalog row
 * stays — live galaxies store their own catalog, and captains who already hold
 * one keep it — but the shop does not list a retired item and a purchase is
 * refused. Code, not config, so every galaxy stops selling at the same deploy
 * with no console paste.
 *
 * `cloak_field`: sold as "hides the stacks around it", but nothing on the
 * server ever read a deployed cloak field — scans showed the stacks anyway.
 */
export const RETIRED_ITEM_KEYS: ReadonlySet<string> = new Set(["cloak_field"]);

export function isRetiredItem(key: string): boolean {
  return RETIRED_ITEM_KEYS.has(key);
}

export function ordnanceItemKey(kind: string): string {
  return ORDNANCE_ITEM_KEYS[kind] ?? kind;
}

/** Limpet plants consume this item (limpets.ts config cost is legacy-ignored). */
export const LIMPET_ITEM_KEY = "limpet_tracker";

/** Beacon deploys consume this item (the old 2,500cr charge-at-deploy died with it). */
export const NAV_BEACON_ITEM_KEY = "nav_beacon";

export function validateItemsCatalog(catalog: ItemsCatalog): string[] {
  const errors: string[] = [];
  if (catalog.shipCloakHours !== undefined && (!Number.isFinite(catalog.shipCloakHours) || catalog.shipCloakHours <= 0)) {
    errors.push("items: shipCloakHours must be > 0");
  }
  const keys = new Set<string>();
  for (const item of catalog.items) {
    if (keys.has(item.key)) errors.push(`items: duplicate key ${item.key}`);
    keys.add(item.key);
    if (item.price <= 0 || item.maxPerTxn <= 0) errors.push(`items ${item.key}: bad price/max`);
    if (item.cloakHours !== undefined && (!Number.isFinite(item.cloakHours) || item.cloakHours <= 0)) {
      errors.push(`items ${item.key}: cloakHours must be > 0`);
    }
  }
  return errors;
}

/**
 * Stored catalogs predating #381 get the cloak-tier devices appended. One
 * copy of the merge: the items loader and the console's write validator both
 * call it, so a paste is judged exactly as it will load.
 */
export function mergeStoredItemsCatalog(stored: ItemsCatalog): ItemsCatalog {
  // A malformed row passes through untouched — the validator judges it as before.
  if (!Array.isArray(stored?.items)) return stored;
  const items = stored.items;
  const have = new Set(items.map((i) => i.key));
  const missing = SHIP_CLOAK_TIER_ITEMS.filter((t) => !have.has(t.key));
  return missing.length === 0 ? stored : { ...stored, items: [...items, ...missing.map((t) => ({ ...t }))] };
}

/** Is this item a ship cloak (the base device or a #381 tier)? */
export function isShipCloakItem(item: Pick<ItemRow, "key" | "cloakHours">): boolean {
  return item.key === SHIP_CLOAK_ITEM_KEY || item.cloakHours !== undefined;
}

/** Hours a ship-cloak device hides you: its tier's hours, else the season knob. */
export function shipCloakHoursFor(
  item: Pick<ItemRow, "cloakHours"> | null | undefined,
  catalog?: Pick<ItemsCatalog, "shipCloakHours"> | null
): number {
  return item?.cloakHours ?? catalog?.shipCloakHours ?? DEFAULT_SHIP_CLOAK_HOURS;
}

/** The one cloak-expiry truth: activation + the catalog's fixed window. */
export function cloakExpiry(
  now: Date,
  catalog?: Pick<ItemsCatalog, "shipCloakHours"> | null,
  item?: Pick<ItemRow, "cloakHours"> | null
): Date {
  const hours = shipCloakHoursFor(item, catalog);
  return new Date(now.getTime() + hours * 3600_000);
}

/** StarNav level that sees through ship cloaks (v1 STARNAV_CLOAK_REVEAL_LEVEL). */
export const STARNAV_CLOAK_REVEAL_LEVEL = 4;

export function isCloaked(cloakedUntil: Date | null, now: Date): boolean {
  return !!cloakedUntil && cloakedUntil > now;
}

/**
 * Cloak-reveal check — THE one visibility truth: StarNav 4+ (v1), where the
 * patrol line's sensor_edge signature ability counts as its VALUE in
 * EFFECTIVE StarNav for cloak detection ONLY (actual StarNav data is
 * untouched): T3 sector_warden +1 (reveals at StarNav 3+), T4
 * starlane_guardian +2 (StarNav 2+). Epic hulls: council_writ carries its
 * own edge VALUE (+2 since #383, the Starlane Guardian's); sensor_mastery (Cartographer's Dream) sees through
 * cloaks outright at ANY StarNav level.
 */
export function seesThroughCloaks(
  starNavLevel: number,
  shipClass?: Pick<import("./ship-catalog.js").ShipClassRow, "specialAbility"> | null
): boolean {
  const ability = shipClass?.specialAbility?.type;
  if (ability === "sensor_mastery") return true;
  const edge =
    ability === "sensor_edge" || ability === "council_writ" ? shipClass!.specialAbility!.value : 0;
  return starNavLevel + edge >= STARNAV_CLOAK_REVEAL_LEVEL;
}
