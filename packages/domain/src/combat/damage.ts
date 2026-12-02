/**
 * Shields-first damage with hull spill — hull spec §3.1. THE one primitive
 * every damage application in the game runs through: resolver losses and
 * attrition, mine/defense entry triggers, hazard entry damage, deliberate
 * ordnance-attack defeats, and siege defeats.
 *
 * Damage lands on shields first; whatever overflows spills to hull at
 * HULL_SPILL_MULTIPLIER (floored). Hull 0 = destroyed — the ONLY
 * destruction path in the game (the v1 0/0/0-stripped rule is deleted).
 */
import { COMBAT_CONFIG } from "./config.js";

export interface HullSpillResult {
  /** Remaining values after the hit. */
  shields: number;
  hull: number;
  /** What the hit cost, split by layer. */
  shieldLoss: number;
  hullLoss: number;
  /** Hull reached 0 — the ship is destroyed. */
  destroyed: boolean;
}

export function applyDamageWithHullSpill(
  ship: { shields: number; hull: number },
  damage: number,
  spillMultiplier: number = COMBAT_CONFIG.HULL_SPILL_MULTIPLIER
): HullSpillResult {
  const dealt = Math.max(0, Math.floor(damage));
  const shieldLoss = Math.min(ship.shields, dealt);
  const overflow = dealt - shieldLoss;
  const hullLoss = Math.min(ship.hull, Math.floor(overflow * spillMultiplier));
  const hull = ship.hull - hullLoss;
  return { shields: ship.shields - shieldLoss, hull, shieldLoss, hullLoss, destroyed: hull === 0 };
}

export interface CombatRowLossResult {
  /** The persistent ship row after the fight. */
  fighters: number;
  shields: number;
  torps: number;
  hull: number;
  /** Hull lost to spill overflow. */
  hullLoss: number;
  destroyed: boolean;
}

/**
 * Apply a resolver's losses to the persistent ship ROW of a participant that
 * may have fought with equipped-item bonuses (hull spec §3.2).
 *
 * The resolver computes shield-directed damage D against the PARTICIPANT's
 * pool (row shields + equipped shields + hull), so equipped shields enlarge
 * D. Spilling that D against the raw row — which does not carry the equipped
 * shields — made a defensive item INCREASE hull damage. Here the spill runs
 * against the same effective shields the resolver saw (so `destroyed` agrees
 * with the participant view), and equipped stats act as a per-fight buffer
 * that absorbs first and is never consumed (the item stays equipped): only
 * the overflow past the equipped amount touches the row. The additive
 * fighter/torpedo bonuses get the same rule, since their attrition is also
 * sized off the boosted participant.
 *
 * Every loss rate the resolver applies is ≤ 1, so the extra D an item adds
 * is ≤ the buffer it provides — an equipped item can never make the row
 * worse. With no equipped bonuses this reduces exactly to
 * applyDamageWithHullSpill + plain attrition subtraction.
 */
export function applyCombatLossesToRow(
  row: { fighters: number; shields: number; torps: number; hull: number },
  equipped: { fighters: number; shields: number; torps: number } | undefined,
  losses: { fighters: number; torpedoes: number },
  damage: number
): CombatRowLossResult {
  const buffer = {
    fighters: Math.max(0, equipped?.fighters ?? 0),
    shields: Math.max(0, equipped?.shields ?? 0),
    torps: Math.max(0, equipped?.torps ?? 0),
  };
  const spill = applyDamageWithHullSpill({ shields: row.shields + buffer.shields, hull: row.hull }, damage);
  const rowShieldLoss = Math.max(0, spill.shieldLoss - buffer.shields);
  return {
    fighters: Math.max(0, row.fighters - Math.max(0, losses.fighters - buffer.fighters)),
    shields: Math.max(0, row.shields - rowShieldLoss),
    torps: Math.max(0, row.torps - Math.max(0, losses.torpedoes - buffer.torps)),
    hull: spill.hull,
    hullLoss: spill.hullLoss,
    destroyed: spill.destroyed,
  };
}
