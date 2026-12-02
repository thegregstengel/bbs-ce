/**
 * Limpet trackers (design signed 2026-07-14) — ordnance-adjacent hull tags.
 * Plant one in a sector; the first NON-OWNER player ship arriving gets it
 * attached SILENTLY. From then on every move of the carrier updates the
 * limpet's last-known sector for the owner — cloak fools sensors, not a
 * device bolted to your hull. Attached limpets expire (config); planted
 * ones wait indefinitely. A paid shipyard sweep scrubs them all and
 * reveals the planters.
 *
 * One limpet per planter per hull (#608): a captain never carries two live
 * attachments from the same planter on the same ship. Extra planted rows in
 * the sector stay planted for a later arrival.
 */

/**
 * No plant price here: a plant consumes one `limpet_tracker` item
 * (LIMPET_ITEM_KEY — the items catalog is the price authority). The legacy
 * `cost` field was dropped 2026-10-08; stored rows still carrying it load
 * fine (the key is ignored).
 */
export interface LimpetConfig {
  /** Per-player-per-galaxy cap across planted + attached. */
  maxPerPlayer: number;
  /** Attached limpets report for this long after latch; planted never expire. */
  attachedExpiryHours: number;
  /** Shipyard sweep fee — flat, charged EVEN IF CLEAN (v1 semantics). */
  sweepCost: number;
}

export const DEFAULT_LIMPET_CONFIG: LimpetConfig = {
  maxPerPlayer: 10,
  attachedExpiryHours: 48,
  sweepCost: 10_000,
};

export function validateLimpetConfig(config: LimpetConfig): string[] {
  const errors: string[] = [];
  if (!Number.isInteger(config.maxPerPlayer) || config.maxPerPlayer < 1) errors.push("limpets: maxPerPlayer must be a positive integer");
  if (!(config.attachedExpiryHours > 0)) errors.push("limpets: attachedExpiryHours must be positive");
  if (!Number.isInteger(config.sweepCost) || config.sweepCost < 0) errors.push("limpets: sweepCost must be a non-negative integer");
  return errors;
}

export interface LatchCandidate {
  /** The arriving player owns this limpet — never self-latches. */
  isOwner: boolean;
  /** Ship cloak active at arrival — no presence, nothing to latch to. */
  shipCloaked: boolean;
  /** PvP-immune players can't be latched (immunity covers deployables). */
  pvpImmune: boolean;
}

/**
 * Latch eligibility (v1 semantics): deployables do NOT spare corp-mates, so
 * corp membership is deliberately absent from the inputs. Cloaked ships have
 * no presence to latch to; PvP immunity shields against all deployables.
 */
export function canLatchLimpet(candidate: LatchCandidate): boolean {
  return !candidate.isOwner && !candidate.shipCloaked && !candidate.pvpImmune;
}

/** Expiry instant for a limpet attached at `attachedAt`. */
export function limpetExpiresAt(attachedAt: Date, config: LimpetConfig): Date {
  return new Date(attachedAt.getTime() + config.attachedExpiryHours * 3_600_000);
}

/**
 * Latch-time expiry — THE Warrant wiring (epic hull, warrant_tracking):
 * when the PLANTER's active ship at latch time is The Warrant, the attached
 * limpet never expires (null). Decided at latch and never revisited: the
 * planter switching hulls later doesn't retro-expire an eternal tracker,
 * and switching TO The Warrant doesn't extend older latches.
 */
export function limpetLatchExpiry(
  planterShipClass: Pick<import("./ship-catalog.js").ShipClassRow, "specialAbility"> | null | undefined,
  attachedAt: Date,
  config: LimpetConfig
): Date | null {
  if (planterShipClass?.specialAbility?.type === "warrant_tracking") return null;
  return limpetExpiresAt(attachedAt, config);
}

/** True when planting one more would exceed the per-player cap (planted + attached). */
export function limpetCapReached(liveCount: number, config: LimpetConfig): boolean {
  return liveCount >= config.maxPerPlayer;
}

/** Planted (or otherwise eligible) limpet row shape for latch selection. */
export interface LimpetLatchPick {
  id: string;
  ownerPlayerId: string;
  /** Oldest wins when the same planter has several waiting in the sector. */
  createdAt: Date;
}

/**
 * One limpet per planter per latch wave (#608).
 *
 * When several of the same owner's planted trackers wait in a sector, only
 * the oldest latches; the rest stay planted. Owners who already have an
 * attached tracker on the target hull are skipped entirely so a re-entry
 * cannot dual-latch.
 */
export function pickLimpetLatches<T extends LimpetLatchPick>(
  eligible: readonly T[],
  alreadyAttachedOwnerIds: ReadonlySet<string>
): T[] {
  const chosen = new Map<string, T>();
  const ordered = [...eligible].sort((a, b) => {
    const byTime = a.createdAt.getTime() - b.createdAt.getTime();
    return byTime !== 0 ? byTime : a.id.localeCompare(b.id);
  });
  for (const row of ordered) {
    if (alreadyAttachedOwnerIds.has(row.ownerPlayerId)) continue;
    if (chosen.has(row.ownerPlayerId)) continue;
    chosen.set(row.ownerPlayerId, row);
  }
  return [...chosen.values()];
}
