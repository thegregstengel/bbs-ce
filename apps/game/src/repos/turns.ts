/**
 * Turn spending — the one copy of v1's calculateAndConsumeTurns semantics:
 * lazy cycle-boundary regen, then spend, inside the caller's player-row lock.
 * Every turn-costing module (nav, trade, …) goes through this. Async since
 * leg 4: the cycle length rides the turn_costs config (cached loader), so
 * no call site can spend against the wrong boundary. Since #337 the regen
 * regime ("reset" vs banked "accrue") rides the same config, resolved in
 * ONE place: `turnStateFor` → domain `turnStateUnder`.
 *
 * When a boundary materializes here (#601), a Paragon in Fed Space is towed
 * (sector written inside applyFedTowOnRegen). Callers that later set their
 * own `sectorNumber` (move/warp) still land at their destination.
 */
import { turnStateUnder, type TurnCostsConfig, type TurnState } from "@bbs/domain";
import { getTurnCosts } from "./config.js";
import type { PlayerRow } from "./players.js";
import { applyFedTowOnRegen } from "./fedTow.js";

export class InsufficientTurnsError extends Error {
  constructor(msUntilReset: number) {
    const minutes = Math.max(1, Math.ceil(msUntilReset / 60_000));
    super(`No turns remaining. Resets in ${minutes} minutes.`);
  }
}

/**
 * A player's tank as of `now` under their galaxy's turn_costs config —
 * read-only (nothing is written). Every reader/writer of the tank calls this.
 */
export async function turnStateFor(
  db: unknown,
  player: Pick<PlayerRow, "galaxyId" | "turns" | "maxTurns" | "lastTurnReset">,
  now: Date
): Promise<{ config: TurnCostsConfig; state: TurnState }> {
  const config = await getTurnCosts(db as never, player.galaxyId, now);
  return { config, state: turnStateUnder(config, player, now) };
}

/** Fields to merge into the player UPDATE. Throws InsufficientTurnsError. */
export async function spendTurns(
  db: unknown,
  player: PlayerRow,
  cost: number,
  now: Date
): Promise<Pick<PlayerRow, "turns" | "lastTurnReset">> {
  const { state } = await turnStateFor(db, player, now);
  if (state.remaining < cost) {
    throw new InsufficientTurnsError(state.nextReset.getTime() - now.getTime());
  }
  if (state.shouldReset) {
    await applyFedTowOnRegen(db as never, player, now);
  }
  return { turns: state.remaining - cost, lastTurnReset: state.lastReset };
}
