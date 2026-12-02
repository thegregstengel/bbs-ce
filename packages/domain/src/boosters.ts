/**
 * Timed reward boosters (events C4: `booster_xp` / `booster_credit`,
 * +25% for 4h) — THE one read path and THE one write shape.
 *
 * Stored on `players.boosters` (jsonb) as
 * `{ xp?: { pct, expiresAt }, credit?: { pct, expiresAt } }` — `pct` a
 * FRACTION (0.25), `expiresAt` an ISO timestamp. Activation writes through
 * {@link activateBooster}; every earning site reads through
 * {@link boosterMultiplier} / {@link creditBoostBonus}.
 *
 * Bug 2026-09-29 (player report): activation wrote the booster, but only the
 * mission-claim path ever read it — XP from trades/combat/exploration/planets
 * and every credit faucet ignored it, so an active booster looked inert.
 *
 * Coverage (what "+25% XP / credit rewards" promises):
 * - XP: EVERY source — the multiplier rides awardXp, the one XP path.
 * - Credits: income the GAME pays for play — trade & smuggling PROFIT
 *   (never gross revenue: a bonus on the sale price would let a buy→sell
 *   round trip print credits), NPC loot + named-NPC head money, trader
 *   robbery, port raze loot, faction bounty claim redemption, landmark
 *   caches, mission/goal/streak rewards. NOT credits moved between players
 *   (PvP/fleet loot, player-posted bounty cash, planet raids), transfers,
 *   refunds, trade-ins or passive holding income (trading posts, tax skim).
 *
 * Pure: the clock is injected (`now`) — no ambient time.
 */

export type BoosterStat = "xp" | "credit";

export interface ActiveBooster {
  /** Bonus as a FRACTION (0.25 = +25%). */
  pct: number;
  /** ISO timestamp; the booster is live strictly before it. */
  expiresAt: string;
}

export type BoosterState = Partial<Record<BoosterStat, ActiveBooster>>;

/** Player-facing coverage copy — the one string the item card shows. */
export const BOOSTER_COVERAGE: Record<BoosterStat, string> = {
  xp: "XP from every source",
  credit: "credits earned (trade & smuggling profit, NPC loot, faction bounty claims, landmark, mission & goal rewards)",
};

function boosterOf(boosters: unknown, stat: BoosterStat): { pct: number; expiresAtMs: number } | null {
  if (!boosters || typeof boosters !== "object") return null;
  const raw = (boosters as Record<string, unknown>)[stat];
  if (!raw || typeof raw !== "object") return null;
  const { pct, expiresAt } = raw as { pct?: unknown; expiresAt?: unknown };
  if (typeof pct !== "number" || !Number.isFinite(pct) || pct <= 0) return null;
  const expiresAtMs =
    typeof expiresAt === "number"
      ? expiresAt
      : typeof expiresAt === "string"
        ? Date.parse(expiresAt)
        : expiresAt instanceof Date
          ? expiresAt.getTime()
          : Number.NaN;
  if (!Number.isFinite(expiresAtMs)) return null;
  return { pct, expiresAtMs };
}

/** Is `stat`'s booster live at `now`? */
export function isBoosterActive(boosters: unknown, stat: BoosterStat, now: Date): boolean {
  const b = boosterOf(boosters, stat);
  return !!b && now.getTime() < b.expiresAtMs;
}

/** 1 + pct while `stat`'s booster is live at `now`; 1 otherwise (absent, expired, malformed). */
export function boosterMultiplier(boosters: unknown, stat: BoosterStat, now: Date): number {
  const b = boosterOf(boosters, stat);
  return b && now.getTime() < b.expiresAtMs ? 1 + b.pct : 1;
}

/**
 * The EXTRA credits an active credit booster adds on top of `earned`
 * (floored; 0 when inactive or `earned` ≤ 0 — a loss is never boosted).
 * Add it to the credit delta alongside the base amount.
 */
export function creditBoostBonus(earned: number, boosters: unknown, now: Date): number {
  if (!(earned > 0)) return 0;
  return Math.floor(earned * (boosterMultiplier(boosters, "credit", now) - 1));
}

/** `earned` plus its credit-booster bonus. */
export function boostCredits(earned: number, boosters: unknown, now: Date): number {
  return earned + creditBoostBonus(earned, boosters, now);
}

/**
 * Activation write: stamps `stat` live for `hours` from `now`, keeping the
 * other stat untouched. Re-activating while live REFRESHES the window from
 * `now` (v1 parity — boosters never stack).
 */
export function activateBooster(
  boosters: unknown,
  effect: { stat: BoosterStat; pct: number; hours: number },
  now: Date
): BoosterState {
  const next: Record<string, unknown> =
    boosters && typeof boosters === "object" ? { ...(boosters as Record<string, unknown>) } : {};
  next[effect.stat] = {
    pct: effect.pct,
    expiresAt: new Date(now.getTime() + effect.hours * 3_600_000).toISOString(),
  } satisfies ActiveBooster;
  return next as BoosterState;
}
