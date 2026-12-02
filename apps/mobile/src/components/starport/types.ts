import type { CombatStat } from '../../constants/resourceTypes';
import type { ReputationPricingInfo } from '../../contexts/PortContext';

/**
 * Starport shared types (3.0 E4, #510). Moved out of StarportScreen so each
 * place page / Panel can type its slice without importing the screen.
 */

/**
 * What every Shipyard panel gets. `busy` is the ONE processing flag the old
 * modal shared across every card (a rename in flight greys the repair button
 * too) — kept in the screen so the four Panels still share it.
 */
export interface ShipyardCtx {
  starportId: string;
  shipInfo: any;
  loadingShipInfo: boolean;
  reloadShipInfo: () => Promise<void>;
  busy: boolean;
  setBusy: (b: boolean) => void;
  /** Arrest-at-dock routing (factions §14) — every dock action failure goes through here. */
  surfaceFailure: (title: string, response: any, fallback: string) => void;
  reputationPricing: ReputationPricingInfo | null;
  /** Restock unit price: wire quote on pg (service discount included); legacy = adjusted constant. */
  restockUnitPrice: (stat: CombatStat) => number;
  /** A successful repair hands its receipt up for the RepairCompleteModal. */
  onRepaired: (result: any) => void;
}

/**
 * One row of the Supply shelf, straight off the live items catalog. Prices,
 * names, per-purchase maxima and the ordnance kind are ALL the server's.
 */
export interface SupplyItem {
  key: string;
  name: string;
  price: number;
  /** Vestigial: the per-transaction cap was removed. Still on the wire. */
  maxPerTxn: number;
  ordnanceKind: string | null;
}

/** Presentation copy only — keyed by the server's catalog item keys. */
export const SUPPLY_ICONS: Record<string, string> = {
  nav_beacon: '📡',
  proximity_mine: '💣',
  limpet_tracker: '🛰️',
  sentry_drone: '🤖',
  turret: '🔫',
  sensor_buoy: '📡',
  cloak_field: '🫥',
};
export const SUPPLY_DESCRIPTIONS: Record<string, string> = {
  nav_beacon: 'Mark a sector with a public message • Deploy from the Ship screen',
  proximity_mine: 'Detonates on hostile entry — the only ordnance that fires by itself.',
  limpet_tracker: 'Plant in any sector — latches onto the first enemy ship through and tracks where it goes. No damage. Targets can sweep it off.',
  sentry_drone: 'Passive armed presence. Holds a sector until somebody deliberately attacks it.',
  turret: 'The heaviest passive presence in the catalog — expensive, and hard to shift.',
  sensor_buoy: 'A quiet watcher: no teeth, but it alerts you when a ship enters its sector.',
  cloak_field: 'Retired — has no effect and is no longer sold.',
};

// Ship catalog entry — full class specs sourced from the backend SHIP_CLASSES
// single source of truth (#998), fetched via portGetShipCatalog. The app no
// longer keeps its own hardcoded copy of the roster.
export interface ShipCatalogEntry {
  classKey: string;
  name: string;
  faction: string;
  role: string;
  tier: number;
  cost: number;
  xpRequired: number;
  factionLocked: boolean;
  special: string;
  baseStats: { holds: number; shields: number; fighters: number; torps: number };
  upgradeCaps: { holds: number; shields: number; fighters: number; torps: number };
  escape: number;
  /** Epic hulls (grant-only): rendered in their own section at the bottom. */
  epic?: boolean;
  /** false = "???" silhouette (server redacts name/stats until someone in the galaxy earns one). */
  revealed?: boolean;
  /** W3 #379: what unlocks this tier — a level ("Level 85") or Legend ("Legend 5", T7). */
  unlock?: { kind: 'level' | 'legend'; value: number; label: string } | null;
}

const DRIVE_NAMES: Record<string, string> = { warp: 'Warp drive', tesseract: 'Tesseract', starnav: 'StarNav' };

/**
 * Display lines for a server hull-swap quote (#349 trade-in + #350 drive
 * refit). Every number is the server's — nothing is priced here.
 */
export function swapLines(q: any): string[] {
  if (!q?.hasOldHull) return [];
  const lines: string[] = [];
  if (q.oldHullKept) {
    lines.push(
      q.keptReason === 'drive_wont_fit'
        ? 'Old hull kept in your Hangar — it carries a drive this hull can\'t mount (no trade-in).'
        : q.keptReason === 'no_trade_in_value'
          ? 'Old hull kept in your Hangar — it has no trade-in value.'
          : 'Old hull kept in your Hangar.',
    );
  } else {
    lines.push(`Trade-in: −${q.tradeInCredit.toLocaleString()} cr (old hull sold)`);
    // #396 (next season): the old hull's upgrade rungs refund on trade-in.
    if (q.rungRefund > 0) lines.push(`Upgrade rungs refunded: −${q.rungRefund.toLocaleString()} cr`);
  }
  for (const d of q.drives ?? []) {
    const name = `${DRIVE_NAMES[d.drive] ?? d.drive}${d.drive === 'tesseract' ? '' : ` L${d.level}`}`;
    lines.push(d.transfers ? `${name} transfers: +${d.fee.toLocaleString()} cr refit` : `${name} stays aboard the old hull`);
  }
  if (q.cargo?.volume > 0) {
    lines.push(
      q.cargo.fits
        ? `Cargo transfers (${q.cargo.volume}/${q.cargo.capacity} holds)`
        : q.oldHullKept
          ? `Cargo: ${q.cargo.capacity} of ${q.cargo.volume} holds transfer; the rest stays aboard the old hull`
          : q.blocked ?? 'Cargo won\'t fit',
    );
  }
  if (!q.oldHullKept && q.tradeInCredit > 0) {
    lines.push(q.rungRefund > 0 ? 'Tech modules go with the old hull.' : 'Tech modules and stat upgrades go with the old hull.');
  } else if (q.oldHullKept && q.rungRefundValue > 0 && q.keptReason === 'requested') {
    lines.push(`Trading it in would also refund ${q.rungRefundValue.toLocaleString()} cr of upgrade rungs.`);
  }
  return lines;
}

/** "base → max" cells for a hull's stat grid (base + floor(base × cap)). */
export function hullStatCells(ship: { baseStats: { holds: number; shields: number; fighters: number; torps: number }; upgradeCaps?: { holds?: number; shields?: number; fighters?: number; torps?: number } | null; escape: number }) {
  const b = ship.baseStats;
  const c = ship.upgradeCaps ?? {};
  const arrow = (base: number, cap: number) => `${base} → ${base + Math.floor(base * cap)}`;
  return [
    { value: arrow(b.holds, c.holds ?? 1.0), label: 'Holds' },
    { value: arrow(b.shields, c.shields ?? 0.5), label: 'Shields' },
    { value: arrow(b.fighters, c.fighters ?? 1.0), label: 'Fighters' },
    { value: arrow(b.torps, c.torps ?? 1.0), label: 'Torps' },
    { value: `${Math.round(ship.escape * 100)}%`, label: 'Escape' },
  ];
}
