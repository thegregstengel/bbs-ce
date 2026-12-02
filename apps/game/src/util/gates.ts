/**
 * Level-gate enforcement (progression spec §4). Router-layer: XP only ever
 * grows, and gates are ≥ checks, so check-then-act is race-safe.
 */
import { TRPCError } from "@trpc/server";
import {
  gateFor,
  hullTierBlockReason,
  legendGateBlock,
  levelForXp,
  meetsLevelGate,
  type LegendUnlockKey,
  type ProgressionConfig,
} from "@bbs/domain";

/**
 * Gate against an explicit minimum level. Used where the requirement lives on
 * its own module config rather than the `level_gates` table — e.g.
 * `planet_config.defense.layLevelGate`, which defaults in for live galaxies
 * that predate the knob (a missing `level_gates` row would fail OPEN at 1).
 * ONE copy of the message.
 */
export function requireLevel(progression: ProgressionConfig, xp: number, need: number): void {
  const reason = levelBlockReason(progression, xp, need);
  if (reason) throw new TRPCError({ code: "PRECONDITION_FAILED", message: reason });
}

/**
 * The non-throwing twin — previews (planets.info's mineLayRules) render the
 * EXACT reason the write path would raise, from the same comparison.
 */
export function levelBlockReason(progression: ProgressionConfig, xp: number, need: number): string | null {
  if (meetsLevelGate(xp, need, progression.curve)) return null;
  return `Requires level ${need} (you are level ${levelForXp(xp, progression.curve)})`;
}

export function requireGate(progression: ProgressionConfig, xp: number, contentKind: string, contentKey: string): void {
  requireLevel(progression, xp, gateFor(progression, contentKind, contentKey));
}

/**
 * Legend gates (#377) — THE wrapper every Legend-gated write path calls
 * (`hull.t7`, `structure.l8`, `luxury.top`, `cosmetic.legend40`). The check
 * itself is domain `legendGateBlock` over the one Legend rank function, so
 * a preview's reason and the write path's error are the same string.
 */
export function legendBlockReason(progression: ProgressionConfig, xp: number, key: LegendUnlockKey): string | null {
  return legendGateBlock({ xp }, key, progression)?.reason ?? null;
}

export function requireLegend(progression: ProgressionConfig, xp: number, key: LegendUnlockKey): void {
  const reason = legendBlockReason(progression, xp, key);
  if (reason) throw new TRPCError({ code: "PRECONDITION_FAILED", message: reason });
}

/**
 * Hull tier gate (W3 #379) — THE domain hullTierGate: the stored ship_tier
 * level gate (T6 falls back to its shipped L85 on rows that predate it, never
 * failing open), and for T7 the shared Legend gate (`hull.t7` →
 * legendGateBlock, same reason text as requireLegend). Replaces
 * requireGate("ship_tier").
 */
export function requireHullTier(progression: ProgressionConfig, xp: number, tier: number): void {
  const reason = hullTierBlockReason(progression, xp, tier);
  if (reason) throw new TRPCError({ code: "PRECONDITION_FAILED", message: reason });
}
