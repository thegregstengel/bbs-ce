/**
 * Navigation rules — turn costs, exploration XP, wormhole transit. Faithful
 * port of v1 `nav/moveV1.ts`, `nav/scanV1.ts`, `nav/useWormholeV1.ts`
 * (2026-07-08 scout). Costs are exported constants headed for game_config
 * (A7: costs become config); RNG is injected (wormhole scatter).
 *
 * Deliberately NOT here (they port with their own modules): warp drive /
 * tesseract routing (ship tech), mine/defense/limpet entry triggers
 * (deployables), NPC encounters + customs scans (combat/NPC), cloak-break
 * (ship), streak/mission dispatch (missions).
 */

import { TECHHUB_EFFECTS } from "./techhub.js";
import { TURN_COSTS } from "./progression.js";

// Turn costs derive from THE catalog (progression §5 — one copy); these
// aliases keep the nav API stable for callers that want the defaults.
export const MOVE_TURN_COST = TURN_COSTS.move;
export const WORMHOLE_TURN_COST = TURN_COSTS.wormhole;
/** Unstable wormholes scatter to a random sector this often (v1: 0.20). */
export const UNSTABLE_WORMHOLE_SCATTER_CHANCE = 0.2;

export const SCAN_MIN_RADIUS = 1;
export const SCAN_MAX_RADIUS = 3;
/**
 * v1: scan cost = radius turns (the mechanics doc's flat-1 table is stale).
 * `perRadius` is the `turn_costs.scanPerRadius` knob (default 1) — the
 * radius×rate SHAPE stays here; the rate is season config.
 */
export function scanTurnCost(radius: number, perRadius: number = TURN_COSTS.scanPerRadius): number {
  if (!Number.isInteger(radius) || radius < SCAN_MIN_RADIUS || radius > SCAN_MAX_RADIUS) {
    throw new RangeError(`scan radius must be an integer in [${SCAN_MIN_RADIUS}, ${SCAN_MAX_RADIUS}]`);
  }
  return radius * perRadius;
}

/** First-visit exploration XP (v1 moveV1.ts:258-269): base + per-POI bonuses. */
export const EXPLORATION_XP = {
  base: 10,
  port: 25,
  planet: 50,
  landmark: 100,
} as const;

export interface SectorPoiSummary {
  hasPort: boolean;
  hasPlanet: boolean;
  hasLandmark: boolean;
}

/** XP for first entering a sector; `xpMultiplier` is the galaxy's (v1: floor after scaling). */
export function explorationXp(poi: SectorPoiSummary, xpMultiplier = 1): number {
  const raw =
    EXPLORATION_XP.base +
    (poi.hasPort ? EXPLORATION_XP.port : 0) +
    (poi.hasPlanet ? EXPLORATION_XP.planet : 0) +
    (poi.hasLandmark ? EXPLORATION_XP.landmark : 0);
  return Math.floor(raw * xpMultiplier);
}

// ---------------------------------------------------------------------------
// Warp / tesseract / StarNav (v1 pathfinding.ts + types/index.ts)
// ---------------------------------------------------------------------------

/**
 * v1 calculateWarpCost: hop count compressed by drive level, never free.
 * warp_optimizer (tech hub) shaves TECHHUB_EFFECTS.WARP_OPTIMIZER_TURN_DISCOUNT
 * off the total, still floored at 1 — and NEVER applies to tesseract's flat cost.
 * `roleTurnDiscount` is the explorer-branch perk (meta-social spec §6),
 * stacked with the optimizer under the same floor; tesseract stays exempt.
 */
export function warpTurnCost(distance: number, warpLevel: number, warpOptimizer = false, roleTurnDiscount = 0): number {
  const base = Math.ceil(distance / Math.max(1, warpLevel));
  return Math.max(1, base - (warpOptimizer ? TECHHUB_EFFECTS.WARP_OPTIMIZER_TURN_DISCOUNT : 0) - roleTurnDiscount);
}

/** Tesseract instant jump to any visited sector (v1 TESSERACT_FLAT_TURNS) — catalog default; write paths read `turn_costs.tesseract`. */
export const TESSERACT_TURN_COST = TURN_COSTS.tesseract;

/**
 * Warp / tesseract destination gate (#584).
 *
 * Ordinarily a captain may only jump to a sector they have personally
 * visited. A corporation's owned planets act as shared navigation buoys:
 * any member may warp there without a prior visit. Sensor buoys stay
 * tattletales (#414) — this is not a second deployable kind.
 */
export function canWarpToSector(opts: { visited: boolean; corpPlanetBuoy: boolean }): boolean {
  return opts.visited || opts.corpPlanetBuoy;
}

export type DetailTier = "empty" | "poi" | "full";

/** v1 DETAIL_TIER_TABLE: what a StarNav of `level` resolves at each hop. */
const DETAIL_TIER_TABLE: DetailTier[][] = [
  [],
  ["empty"],
  ["empty", "empty"],
  ["poi", "empty", "empty"],
  ["full", "poi", "empty"],
  ["full", "full", "poi"],
];

/**
 * Sweep range in hops for an EFFECTIVE StarNav level. `cap` is the hull's
 * range ceiling — ship-catalog `scanRangeCap` (3 for every hull; 4 for the
 * Cartographer's Dream, #383). Omitted = the shared ceiling of 3.
 */
export function starNavRange(level: number, cap = 3): number {
  if (level <= 0) return 0;
  return Math.min(level, cap);
}

/**
 * `level` is the EFFECTIVE StarNav level: installed drive + perks
 * (sensor_mastery is +1), so it can exceed the table's top row. Clamp instead
 * of falling off the end — an off-table index used to resolve every hop as
 * "empty", making the best sensors in the game scan worse than L3
 * (playtest 2026-08-03).
 */
export function starNavDetailTier(level: number, hopsAway: number): DetailTier {
  const index = Math.min(Math.max(0, Math.floor(level)), DETAIL_TIER_TABLE.length - 1);
  const tiers = DETAIL_TIER_TABLE[index]!;
  if (hopsAway < 1 || hopsAway > tiers.length) return "empty";
  return tiers[hopsAway - 1]!;
}

// ---------------------------------------------------------------------------
// Ghost contacts + map bearings (v1 StarNav restoration)
// ---------------------------------------------------------------------------

/** 8-point compass bearing. Grid Y grows SOUTH, so north is −dy. */
export type Bearing = "N" | "NE" | "E" | "SE" | "S" | "SW" | "W" | "NW";

/** Counter-clockwise from east, matching atan2(−dy, dx) / (π/4). */
const BEARING_BY_OCTANT: readonly Bearing[] = ["E", "NE", "N", "NW", "W", "SW", "S", "SE"];

/**
 * 8-point bearing from a grid delta (target − origin). Null for a zero delta:
 * a sector has no bearing from itself.
 */
export function bearingFromDelta(dx: number, dy: number): Bearing | null {
  if (dx === 0 && dy === 0) return null;
  const angle = Math.atan2(-dy, dx);
  const octant = Math.round(((angle + 2 * Math.PI) % (2 * Math.PI)) / (Math.PI / 4)) % 8;
  return BEARING_BY_OCTANT[octant]!;
}

/**
 * Ghost contacts — v1's outer scanner ring: sectors ONE HOP beyond what the
 * sweep actually resolves, reported as a sector number and a bearing and
 * nothing else (no region, no counts, no links).
 *
 * Gated to the top sensor tiers on purpose. starNavRange() saturates at 3, so
 * levels 4 and 5 buy detail only — the ring is the thing that made the last
 * two upgrades feel like upgrades, and it hands over strictly less than one
 * more hop of real range would.
 */
export const STARNAV_GHOST_CONTACT_LEVEL = 4;

/** `level` is the EFFECTIVE StarNav level (installed device + sensor_mastery). */
export function starNavSeesGhostContacts(level: number): boolean {
  return Math.floor(level) >= STARNAV_GHOST_CONTACT_LEVEL;
}

export interface WormholeTransit {
  fromSector: number;
  toSector: number;
  bidirectional: boolean;
  stable: boolean;
}

export type WormholeExit =
  | { kind: "invalid"; reason: string }
  | { kind: "exit"; sector: number; scattered: boolean };

/**
 * Resolve a wormhole transit from `atSector`. Unstable wormholes scatter to a
 * uniform random sector with probability UNSTABLE_WORMHOLE_SCATTER_CHANCE —
 * `rng` ∈ [0,1) injected, `sectorCount` bounds the scatter target.
 */
export function resolveWormholeExit(
  wormhole: WormholeTransit,
  atSector: number,
  rng: () => number,
  sectorCount: number
): WormholeExit {
  let exit: number;
  if (atSector === wormhole.fromSector) {
    exit = wormhole.toSector;
  } else if (atSector === wormhole.toSector && wormhole.bidirectional) {
    exit = wormhole.fromSector;
  } else {
    return { kind: "invalid", reason: "Wormhole is not traversable from this sector" };
  }
  if (!wormhole.stable && rng() < UNSTABLE_WORMHOLE_SCATTER_CHANCE) {
    return { kind: "exit", sector: Math.floor(rng() * sectorCount), scattered: true };
  }
  return { kind: "exit", sector: exit, scattered: false };
}
