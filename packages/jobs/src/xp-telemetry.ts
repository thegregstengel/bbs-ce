/**
 * Season-pacing telemetry — the write half of `xp_daily`.
 *
 * Lives in @bbs/jobs because BOTH sides award XP: the game's faucets (trade,
 * combat, exploration, NPC encounters) and the jobs package's event/mission
 * claims. One recorder, one table, one shape.
 *
 * Why this exists: `players.xp` is a running total with no history and
 * `game_log` records the action but not the XP it produced, so a finished
 * season could not tell you its own XP/day — let alone WHICH faucet produced
 * it. Under the 100-ladder (proposal 2026-08-15) the divisor is tuned per
 * season, and tuning without measurement is guessing.
 *
 * There is NO backfill. XP not recorded here is unattributable forever.
 */
import { sql } from "drizzle-orm";
import type { XpSource } from "@bbs/domain";

/** Minimal surface so this accepts a Db, a transaction, or a test double. */
type Executor = { execute: (query: ReturnType<typeof sql>) => Promise<unknown> };

export interface XpDailyRecord {
  galaxyId: string;
  playerId: string;
  source: XpSource;
  /** XP actually granted — post source-weight, post season multiplier. */
  gained: number;
  now?: Date;
}

/**
 * Fold one XP award into its (galaxy, player, day, source) bucket.
 *
 * MUST run in the same transaction as the `players.xp` write, or a rolled-back
 * award leaves a phantom row in the pacing data.
 *
 * Zero and negative gains are skipped: a loss under `lossXpMultiplier: 0` is
 * not a pacing data point, and counting it would swamp the `awards`
 * denominator with no-ops.
 */
export async function recordXpDaily(tx: Executor, input: XpDailyRecord): Promise<void> {
  if (!Number.isFinite(input.gained) || input.gained <= 0) return;
  const day = (input.now ?? new Date()).toISOString().slice(0, 10);
  await tx.execute(sql`
    insert into xp_daily (galaxy_id, player_id, day, source, gained, awards)
    values (${input.galaxyId}, ${input.playerId}::uuid, ${day}::date, ${input.source}, ${input.gained}, 1)
    on conflict (galaxy_id, player_id, day, source)
    do update set gained = xp_daily.gained + excluded.gained, awards = xp_daily.awards + 1
  `);
}
