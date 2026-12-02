/**
 * Iron Will back-fill (#342). Until the streak writer started recording
 * `players.stats.longestStreak`, nothing wrote it, so the Iron Will season
 * award was uncollectable. The history it needs DOES exist: every successful
 * turn-spending mutation writes a game_log row (the same trigger the streak
 * writer fires on), so the season's streak is replayable.
 *
 * For every ENROLLED player (leftAt null) this replays the account's whole
 * action-day history through the domain's `advanceStreak` and records the
 * highest count reached on/after the season join day — exactly what the live
 * writer would have recorded. The write is GREATEST(existing, replayed), so
 * running it again (every worker boot does) is a no-op and it can never
 * lower a value the live writer already set.
 */
import { and, eq, inArray, isNull, sql as dsql } from "drizzle-orm";
import { gameLog, players, type Db } from "@bbs/db";
import { STREAK_ACTION_PATHS, replaySeasonLongestStreak, utcDay } from "@bbs/domain";
import { getStreaksConfig } from "./config.js";

export async function backfillSeasonLongestStreaks(db: Db): Promise<{ scanned: number; raised: number }> {
  const enrolled = await db
    .select({ id: players.id, userId: players.userId, joinedAt: players.joinedAt, stats: players.stats })
    .from(players)
    .where(isNull(players.leftAt));
  if (enrolled.length === 0) return { scanned: 0, raised: 0 };

  const dayRows = await db
    .select({
      userId: gameLog.userId,
      day: dsql<string>`to_char(${gameLog.at} at time zone 'UTC', 'YYYY-MM-DD')`.as("day"),
    })
    .from(gameLog)
    .where(
      and(
        inArray(gameLog.action, [...STREAK_ACTION_PATHS]),
        inArray(
          gameLog.userId,
          enrolled.map((p) => p.userId)
        )
      )
    )
    .groupBy(gameLog.userId, dsql`2`);
  const daysByUser = new Map<string, string[]>();
  for (const row of dayRows) {
    const list = daysByUser.get(row.userId) ?? [];
    list.push(row.day);
    daysByUser.set(row.userId, list);
  }

  const config = await getStreaksConfig(db);
  let raised = 0;
  for (const p of enrolled) {
    const replayed = replaySeasonLongestStreak(daysByUser.get(p.userId) ?? [], utcDay(p.joinedAt), config);
    const current = Number((p.stats as Record<string, unknown>).longestStreak ?? 0);
    if (replayed <= current) continue;
    await db
      .update(players)
      .set({
        stats: dsql`jsonb_set(${players.stats}, '{longestStreak}', to_jsonb(greatest(coalesce((${players.stats}->>'longestStreak')::int, 0), ${replayed}::int)))`,
      })
      .where(eq(players.id, p.id));
    raised++;
  }
  return { scanned: enrolled.length, raised };
}
