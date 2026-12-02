/**
 * NPC encounter telemetry (#333 / #413) — the two write helpers behind
 * `npc_encounter_daily`. Vocabulary + rationale: NPC_ENCOUNTER_OUTCOMES in
 * @bbs/domain. Both run INSIDE the caller's transaction, so a contact or a
 * resolution is counted iff the action it describes committed.
 */
import { and, eq, isNull, sql as dsql } from "drizzle-orm";
import { pendingCombat, players, type Db } from "@bbs/db";
import type { NpcEncounterOutcome, NpcEncounterResolution } from "@bbs/domain";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Executor = Tx | Db;

/** +1 on (galaxy, player, UTC day, outcome). */
export async function recordNpcEncounter(
  tx: Executor,
  input: { galaxyId: string; playerId: string; outcome: NpcEncounterOutcome; now?: Date }
): Promise<void> {
  const day = (input.now ?? new Date()).toISOString().slice(0, 10);
  await tx.execute(dsql`
    insert into npc_encounter_daily (galaxy_id, player_id, day, outcome, count)
    values (${input.galaxyId}, ${input.playerId}::uuid, ${day}::date, ${input.outcome}, 1)
    on conflict (galaxy_id, player_id, day, outcome)
    do update set count = npc_encounter_daily.count + 1
  `);
}

/**
 * Stamp the player's pending contact as resolved — and count it — the FIRST
 * time anything decisive happens to it. With `npcId`, only a contact with
 * THAT NPC qualifies (a fight picked with a stranger is not an answer to the
 * hail); without, the player's live contact (the diplomacy paths, which hold
 * it locked). A no-op when there is no such contact or it is already
 * resolved (the second deal with the same trader).
 */
export async function resolvePendingEncounter(
  tx: Executor,
  input: { playerId: string; npcId?: string; outcome: NpcEncounterResolution; now?: Date }
): Promise<void> {
  const [row] = await tx
    .update(pendingCombat)
    .set({ resolution: input.outcome })
    .where(
      and(
        eq(pendingCombat.playerId, input.playerId),
        input.npcId ? eq(pendingCombat.npcId, input.npcId) : undefined,
        isNull(pendingCombat.resolution)
      )
    )
    .returning({ playerId: pendingCombat.playerId });
  if (!row) return;
  const [player] = await tx.select({ galaxyId: players.galaxyId }).from(players).where(eq(players.id, input.playerId));
  if (!player) return;
  await recordNpcEncounter(tx, {
    galaxyId: player.galaxyId,
    playerId: input.playerId,
    outcome: input.outcome,
    ...(input.now ? { now: input.now } : {}),
  });
}
