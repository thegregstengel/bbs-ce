/**
 * Luxury catalog: big-ticket, season-scoped credit sinks priced in days of top
 * income. The baseline catalog contains four items:
 *
 * - **Full-hold cloak** (black market, ~25M): hides the WHOLE hold from
 *   Federation patrol customs scans for `durationHours` (24h). Cargo only —
 *   the SHIP cloak, StarNav-4 reveal and sensors are a separate system.
 * - **Forged credentials** (black market, ~50M): ONE chosen Stardock lets you
 *   dock despite the alignment gate for `durationHours` (7 days). The forgery
 *   passes the GATE, not the WARRANT — arrest-at-dock still seizes the wallet
 *   for a live Federation bounty (docking.ts, one copy of the gate).
 * - **Second module slot** (Stardock, ~100M, the "top" item — Legend unlock `luxury.top`): the
 *   current hull carries a second copy of one fitted stat module (cargo
 *   compressors or shield booster — techhub SECOND_SLOT_MODULES), stacking its
 *   bonus once more. Per hull: stays with a parked hull, gone with a sold or
 *   destroyed one.
 * - **Starbase hull-swap bay** (Stardock, ~40M): switching hulls at a
 *   starbase you OWN moves your cargo across to the new hull (a plain switch
 *   leaves it aboard the old one). Per captain, every starbase you own.
 *
 * Every purchase is credits destroyed (`luxury_purchase` ledger category).
 * Purchases are season-scoped by construction: they hang off this season's
 * player / ship rows, which a new season never inherits.
 *
 * Config key `luxury_catalog` — defaults-fallback (no stored row needed);
 * a stored partial row merges item-by-item over the defaults.
 */
import { legendGateBlock, legendUnlockFor } from "./legend.js";
import type { ProgressionConfig } from "./progression.js";

export const LUXURY_ITEM_KEYS = ["full_hold_cloak", "forged_credentials", "module_slot", "hull_swap_bay"] as const;
export type LuxuryItemKey = (typeof LUXURY_ITEM_KEYS)[number];

/** Where an item is sold: the black-market service (outlaw) or the Stardock (lawful). */
export type LuxuryVendor = "blackmarket" | "stardock";

export interface LuxuryItemRow {
  name: string;
  price: number;
  vendor: LuxuryVendor;
  /**
   * A "top" luxury item: gated by the shared Legend unlock `luxury.top`
   * (legend.ts — Legend 20). The rank lives in THAT table, not here.
   */
  top: boolean;
  /** Effect window in hours for timed items (full-hold cloak, forged credentials). */
  durationHours?: number;
  description: string;
}

export interface LuxuryCatalog {
  /** Master switch — false hides the catalog and refuses purchases (owned effects keep running). */
  enabled: boolean;
  items: Record<LuxuryItemKey, LuxuryItemRow>;
}

export const DEFAULT_LUXURY_CATALOG: LuxuryCatalog = {
  enabled: true,
  items: {
    full_hold_cloak: {
      name: "Full-Hold Cloak",
      price: 25_000_000,
      vendor: "blackmarket",
      top: false,
      durationHours: 24,
      description: "Your whole hold reads empty to Federation patrol customs scans for 24 hours.",
    },
    forged_credentials: {
      name: "Forged Credentials",
      price: 50_000_000,
      vendor: "blackmarket",
      top: false,
      durationHours: 24 * 7,
      description:
        "Papers that clear the alignment gate at ONE Stardock of your choice for 7 days. A live Federation warrant still gets you arrested on arrival.",
    },
    module_slot: {
      name: "Second Module Slot",
      price: 100_000_000,
      vendor: "stardock",
      top: true,
      description:
        "Your current hull carries a second Cargo Compressors or Shield Booster — that bonus stacks again. Stays with this hull; lost if it is sold or destroyed.",
    },
    hull_swap_bay: {
      name: "Starbase Hull-Swap Bay",
      price: 40_000_000,
      vendor: "stardock",
      top: false,
      description: "Switch hulls at any starbase you own and your cargo moves across to the new hull. Lasts the season.",
    },
  },
};

export function isLuxuryItemKey(key: string): key is LuxuryItemKey {
  return (LUXURY_ITEM_KEYS as readonly string[]).includes(key);
}

/** Stored rows merge item-by-item over the defaults (partial pastes keep validating). */
export function mergeStoredLuxuryCatalog(stored: Partial<LuxuryCatalog> | null | undefined): LuxuryCatalog {
  const s = (stored ?? {}) as Partial<LuxuryCatalog>;
  const storedItems = (s.items ?? {}) as Partial<Record<LuxuryItemKey, Partial<LuxuryItemRow>>>;
  const items = Object.fromEntries(
    LUXURY_ITEM_KEYS.map((k) => [k, { ...DEFAULT_LUXURY_CATALOG.items[k], ...(storedItems[k] ?? {}) }])
  ) as Record<LuxuryItemKey, LuxuryItemRow>;
  return { enabled: typeof s.enabled === "boolean" ? s.enabled : DEFAULT_LUXURY_CATALOG.enabled, items };
}

export function validateLuxuryCatalog(catalog: LuxuryCatalog): string[] {
  const errors: string[] = [];
  for (const key of LUXURY_ITEM_KEYS) {
    const row = catalog.items[key];
    if (!row) {
      errors.push(`luxury_catalog: missing item ${key}`);
      continue;
    }
    if (!Number.isInteger(row.price) || row.price <= 0) errors.push(`luxury_catalog ${key}: price must be a positive integer`);
    if (row.vendor !== "blackmarket" && row.vendor !== "stardock") errors.push(`luxury_catalog ${key}: vendor must be blackmarket|stardock`);
    if (typeof row.top !== "boolean") errors.push(`luxury_catalog ${key}: top must be a boolean`);
    if (LUXURY_TIMED_ITEMS.includes(key)) {
      if (row.durationHours === undefined || !Number.isFinite(row.durationHours) || row.durationHours <= 0) {
        errors.push(`luxury_catalog ${key}: durationHours must be > 0`);
      }
    }
  }
  return errors;
}

/** Items whose effect runs for `durationHours` from purchase. */
export const LUXURY_TIMED_ITEMS: readonly LuxuryItemKey[] = ["full_hold_cloak", "forged_credentials"];

/** Expiry of a timed item bought at `now`. */
export function luxuryExpiry(row: Pick<LuxuryItemRow, "durationHours">, now: Date): Date {
  return new Date(now.getTime() + (row.durationHours ?? 0) * 3600_000);
}

/**
 * Legend gate for a luxury row: top items go through THE shared Legend gate
 * (`legendGateBlock`, key `luxury.top`, #377); everything else is open.
 */
export function luxuryLegendDenial(
  row: Pick<LuxuryItemRow, "top">,
  xp: number,
  progression: Pick<ProgressionConfig, "curve" | "paragonXpStep">
): string | null {
  return row.top ? (legendGateBlock({ xp }, "luxury.top", progression)?.reason ?? null) : null;
}

/** The Legend rank a row needs (0 = open) — read from the one unlock table, for display. */
export function luxuryMinLegend(row: Pick<LuxuryItemRow, "top">): number {
  return row.top ? legendUnlockFor("luxury.top").minLegend : 0;
}
