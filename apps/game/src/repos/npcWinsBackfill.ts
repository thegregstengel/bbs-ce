/**
 * NPC-win backfill (#582). Before v3.0.2 nothing counted a PvE fight as a
 * WIN: `kills` went up, but the only "wins" number on any profile was the
 * PvP-only `pvpWins`. The live counter (`stats.npcWins`, pvpSettlement
 * `countNpcWin`) starts at the deploy; this reconstructs the history from
 * `combat_logs`, which records every resolved fight with its winner:
 *
 *   - kind 'pve'    + attacker_player_id = captain + outcome.winner 'attacker'
 *     (player-initiated NPC attacks AND trader robberies that came to blows —
 *     a robbery the trader yielded writes no combat log, and is no fight)
 *   - kind 'ambush' + defender_player_id = captain + outcome.winner 'defender'
 *     (NPC ambushes / warp interruptions the captain beat off)
 *
 * KNOWN GAP: ambushes only reached combat_logs from 2026-10-08. Ambush wins
 * before that are in `kills` but cannot be told apart from PvP kills, so
 * they are not reconstructed — the backfill can only undercount.
 *
 * Where the counts land:
 *   - enrollments still in play (left_at null) → players.stats.npcWins
 *   - enrollments already rolled up at a season end (left_at set) → summed per
 *     account into users.lifetime_stats.npcWins (the season-end rollup is
 *     what would have carried them there)
 *
 * Idempotent: each value is set to GREATEST(current, reconstructed). The log
 * counts every fight the live counter counts (and more, pre-deploy), so the
 * max is the truth on every run — re-running never double-adds. `kills` is
 * not touched (it always counted these). A concurrent game write can clobber
 * the jsonb in a race; re-run to converge.
 */
import { sql } from "drizzle-orm";
import type { Db } from "@bbs/db";

export interface NpcWinsBackfillOptions {
  /** Restrict to one galaxy (default: all). */
  galaxyId?: string;
  /** Write nothing; just count. */
  dryRun?: boolean;
}

export interface NpcWinsBackfillResult {
  /** In-play enrollments with at least one logged NPC win. */
  players: number;
  /** …of which would change (reconstructed > current). */
  playersChanged: number;
  /** Total NPC wins found in the logs for in-play enrollments. */
  seasonWins: number;
  /** Accounts with rolled-up (finished-season) NPC wins in the logs. */
  accounts: number;
  /** …of which would change. */
  accountsChanged: number;
  /** Total NPC wins found for rolled-up enrollments. */
  lifetimeWins: number;
}

type Row = { player_id: string; user_id: string; left_at: Date | null; wins: number | string; current: number | string | null };

/** Logged NPC wins per enrollment (one row per enrollment with ≥1 win). */
async function loggedWins(db: Db, galaxyId?: string): Promise<Row[]> {
  return (await db.execute(sql`
    select p.id as player_id, p.user_id, p.left_at,
           count(cl.id)::int as wins,
           coalesce((p.stats->>'npcWins')::int, 0) as current
    from players p
    join combat_logs cl on cl.galaxy_id = p.galaxy_id and (
         (cl.kind = 'pve'    and cl.attacker_player_id = p.id and cl.outcome->>'winner' = 'attacker')
      or (cl.kind = 'ambush' and cl.defender_player_id = p.id and cl.outcome->>'winner' = 'defender'))
    ${galaxyId ? sql`where p.galaxy_id = ${galaxyId}` : sql``}
    group by p.id
  `)) as unknown as Row[];
}

export async function backfillNpcWins(db: Db, opts: NpcWinsBackfillOptions = {}): Promise<NpcWinsBackfillResult> {
  const rows = await loggedWins(db, opts.galaxyId);
  const res: NpcWinsBackfillResult = {
    players: 0,
    playersChanged: 0,
    seasonWins: 0,
    accounts: 0,
    accountsChanged: 0,
    lifetimeWins: 0,
  };

  const lifetimeByUser = new Map<string, number>();
  for (const r of rows) {
    const wins = Number(r.wins);
    if (r.left_at) {
      lifetimeByUser.set(r.user_id, (lifetimeByUser.get(r.user_id) ?? 0) + wins);
      res.lifetimeWins += wins;
      continue;
    }
    res.players++;
    res.seasonWins += wins;
    if (wins <= Number(r.current ?? 0)) continue;
    res.playersChanged++;
    if (!opts.dryRun) {
      await db.execute(sql`
        update players
        set stats = jsonb_set(stats, '{npcWins}', to_jsonb(greatest(coalesce((stats->>'npcWins')::int, 0), ${wins}::int)))
        where id = ${r.player_id}
      `);
    }
  }

  for (const [userId, wins] of lifetimeByUser) {
    res.accounts++;
    const [u] = (await db.execute(sql`
      select coalesce((lifetime_stats->>'npcWins')::int, 0) as current from users where id = ${userId}
    `)) as unknown as Array<{ current: number | string }>;
    if (!u || wins <= Number(u.current)) continue;
    res.accountsChanged++;
    if (!opts.dryRun) {
      await db.execute(sql`
        update users
        set lifetime_stats = jsonb_set(coalesce(lifetime_stats, '{}'::jsonb), '{npcWins}',
          to_jsonb(greatest(coalesce((lifetime_stats->>'npcWins')::int, 0), ${wins}::int)))
        where id = ${userId}
      `);
    }
  }
  return res;
}
