/**
 * Events repository — the missions redesign (epic #1094 port).
 *
 * Lifecycle: daily/season slates generate deterministically (cycle-keyed
 * ids — idempotent, additive), players lazy-enroll on list, action sites
 * dispatch progress inside their own transactions, completion flips
 * status, rewards pay ONLY on claim (cap-aware turns, items via the
 * registry, standing/alignment through the factions paths).
 */
import { and, eq, gt, inArray, lte, sql as dsql } from "drizzle-orm";
import { events, playerEventProgress, playerGoals, players, type Db } from "@bbs/db";
import {
  DAILY_TEMPLATES,
  DEFAULT_FACTION_CONFIG,
  PERMANENT_EQUIP_SLOTS,
  SEASON_TEMPLATES,
  type FactionConfig,
  applyActionToProgress,
  applyAlignmentDeed,
  activateBooster,
  awardXp,
  boostCredits,
  boosterMultiplier,
  cadenceToBadge,
  dailySlate,
  eventItem,
  missionRewardMultiplier,
  factionSideOf,
  instantiateObjectives,
  turnsAfterGrant,
  validateEventTemplates,
  type ActionData,
  type ActionType,
  type EventObjective,
  type EventRewards,
  type EventTemplate,
  type ProgressionConfig,
  goalProgressDelta,
  type GoalsCatalog,
} from "@bbs/domain";
import { getFactionConfig } from "./config.js";
import { recordXpDaily } from "./xp-telemetry.js";
import { recordCreditFlow } from "./credit-ledger.js";
type PlayerRow = typeof players.$inferSelect;

export class EventError extends Error {
  constructor(
    public readonly code: "NOT_IN_GALAXY" | "NO_SUCH_EVENT" | "NOT_COMPLETED" | "ALREADY_CLAIMED" | "NOT_ACTIVATABLE" | "NO_ITEM",
    message: string
  ) {
    super(message);
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type EventRow = typeof events.$inferSelect;

function dayKey(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** Daily slate: cycle-keyed ids → fresh set each UTC day; stale dailies end. */
export async function generateDailyEvents(db: Db, galaxyId: string, now = new Date()): Promise<{ created: number }> {
  const errors = validateEventTemplates(DAILY_TEMPLATES);
  if (errors.length > 0) throw new Error(errors.join("\n"));
  const today = dayKey(now);
  const endOfDay = new Date(`${today}T23:59:59.999Z`);
  let created = 0;
  await db.transaction(async (tx) => {
    // End prior-cycle dailies still active.
    await tx
      .update(events)
      .set({ status: "ended" })
      .where(
        and(
          eq(events.galaxyId, galaxyId),
          eq(events.cadence, "daily"),
          eq(events.status, "active"),
          dsql`${events.id} not like ${"%__" + today}`
        )
      );
    // #365: 6 of the 15 templates per day, rotating per galaxy (dailySlate
    // guarantees one easy mission for the first-hour checklist).
    for (const template of dailySlate(DAILY_TEMPLATES, galaxyId, today)) {
      const id = `${galaxyId}__daily__${template.key}__${today}`;
      const inserted = await tx
        .insert(events)
        .values({
          id,
          galaxyId,
          cadence: "daily",
          status: "active",
          title: template.title,
          description: template.description,
          tier: template.tier,
          faction: template.faction ?? null,
          minStanding: template.minStanding ?? null,
          minAlignment: template.minAlignment ?? null,
          startAt: now,
          endAt: endOfDay,
          objectives: instantiateObjectives(template),
          rewards: template.rewards,
          createdBy: "system",
        })
        .onConflictDoNothing()
        .returning({ id: events.id });
      created += inserted.length;
    }
  });
  return { created };
}

/** Season slate: idempotent + additive (only missing ids write; progress never resets). */
export async function seedSeasonEvents(db: Db, galaxyId: string, seasonEndAt: Date | null, now = new Date()): Promise<{ created: number }> {
  const errors = validateEventTemplates(SEASON_TEMPLATES);
  if (errors.length > 0) throw new Error(errors.join("\n"));
  const endAt = seasonEndAt ?? new Date(now.getTime() + 120 * 24 * 3600_000); // 120-day fallback
  let created = 0;
  for (const template of SEASON_TEMPLATES) {
    const id = `${galaxyId}__season__${template.key}`;
    const inserted = await db
      .insert(events)
      .values({
        id,
        galaxyId,
        cadence: "season",
        status: "active",
        title: template.title,
        description: template.description,
        tier: template.tier,
        faction: template.faction ?? null,
        minStanding: template.minStanding ?? null,
        minAlignment: template.minAlignment ?? null,
        startAt: now,
        endAt,
        objectives: instantiateObjectives(template),
        rewards: template.rewards,
        createdBy: "system",
      })
      .onConflictDoNothing()
      .returning({ id: events.id });
    created += inserted.length;
  }
  return { created };
}

/**
 * Access gates (events spec + factions spec §4): faction missions are
 * MEMBER-tier at minimum — side (±500) AND own-faction standing ≥ 1,000 —
 * and elite-tier faction missions additionally demand |alignment| ≥ 750.
 * Template minStanding/minAlignment remain as extra gates on top.
 */
function canAccess(event: EventRow, player: PlayerRow, factions: FactionConfig = DEFAULT_FACTION_CONFIG): boolean {
  if (event.faction) {
    if (factionSideOf(player.alignment, factions) !== event.faction) return false;
    const standing = ((player.standing ?? {}) as Record<string, number>)[event.faction] ?? 0;
    if (standing < Math.max(event.minStanding ?? 0, factions.memberStanding)) return false;
    if (event.tier === "elite" && Math.abs(player.alignment) < factions.eliteAlignment) return false;
  } else if (event.minStanding) {
    const standing = ((player.standing ?? {}) as Record<string, number>)["federation"] ?? 0;
    if (standing < event.minStanding) return false;
  }
  if (event.minAlignment && Math.abs(player.alignment) < event.minAlignment) return false;
  return true;
}

/** #365 level-band credit multiplier — DAILY missions only (season arcs and GM events keep their authored pay). */
function rewardMultiplierFor(event: Pick<EventRow, "cadence">, level: number): number {
  return event.cadence === "daily" ? missionRewardMultiplier(level) : 1;
}

function scaledRewards(event: Pick<EventRow, "cadence" | "rewards">, level: number): EventRewards {
  const rewards = event.rewards as EventRewards;
  const multiplier = rewardMultiplierFor(event, level);
  return multiplier === 1 ? rewards : { ...rewards, credits: rewards.credits * multiplier };
}

/** List + LAZY ENROLL: every visible active event gets a progress row (no accept step, no cap). */
export async function listEvents(db: Db, player: PlayerRow, now = new Date(), factions: FactionConfig = DEFAULT_FACTION_CONFIG) {
  return db.transaction(async (tx) => {
    const active = await tx
      .select()
      .from(events)
      .where(and(eq(events.galaxyId, player.galaxyId), eq(events.status, "active"), gt(events.endAt, now)));
    const visible = active.filter((e) => canAccess(e, player, factions));
    if (visible.length > 0) {
      await tx
        .insert(playerEventProgress)
        .values(visible.map((e) => ({ eventId: e.id, playerId: player.id, status: "active" })))
        .onConflictDoNothing();
    }
    const progressRows = visible.length
      ? await tx
          .select()
          .from(playerEventProgress)
          .where(and(eq(playerEventProgress.playerId, player.id), inArray(playerEventProgress.eventId, visible.map((e) => e.id))))
      : [];
    const progressByEvent = new Map(progressRows.map((r) => [r.eventId, r]));
    return visible.map((event) => {
      const row = progressByEvent.get(event.id);
      const objectives = event.objectives as EventObjective[];
      const progress = (row?.progress ?? {}) as Record<string, number>;
      return {
        id: event.id,
        badge: cadenceToBadge(event.cadence),
        cadence: event.cadence,
        title: event.title,
        description: event.description,
        tier: event.tier,
        endAt: event.endAt?.toISOString() ?? null,
        objectives: objectives.map((o) => ({
          id: o.id,
          description: o.description,
          count: o.count,
          progress: Math.min(o.count, progress[o.id] ?? 0),
        })),
        // #365: daily credits shown at THIS captain's level band — the
        // number the claim will pay (before boosters).
        rewards: scaledRewards(event, player.level),
        rewardMultiplier: rewardMultiplierFor(event, player.level),
        status: row?.status ?? "active",
        claimable: row?.status === "completed",
      };
    });
  });
}

/**
 * Progress dispatch — call INSIDE the acting transaction after the action
 * commits its own effects. Cheap when the player has no active progress.
 */
/**
 * Goal progress (missions spec §4) — the second consumer of the action
 * stream. Catalog rows matching the action get an atomic upsert-increment;
 * tier completion is derived at read/claim time (no per-tier state writes).
 */
export async function dispatchGoalAction(
  tx: Tx,
  player: PlayerRow,
  catalog: GoalsCatalog,
  actionType: ActionType,
  data: ActionData
): Promise<void> {
  for (const goal of catalog.goals) {
    const delta = goalProgressDelta(goal, actionType, data);
    if (delta <= 0) continue;
    await tx
      .insert(playerGoals)
      .values({ playerId: player.id, goalId: goal.id, progress: delta })
      .onConflictDoUpdate({
        target: [playerGoals.playerId, playerGoals.goalId],
        set: { progress: dsql`${playerGoals.progress} + ${delta}` },
      });
  }
}

export async function dispatchEventAction(
  tx: Tx,
  player: PlayerRow,
  actionType: ActionType,
  data: ActionData,
  now = new Date()
): Promise<void> {
  // Enrollment is SELF-HEALING (playtest 2026-08-03: two reporters accrued
  // nothing until their first events.list). The dispatch walks every active
  // event — enrolled or not — and UPSERTS the row the moment an action
  // actually moves an objective, so a player who never opens the Events
  // screen still banks the work they did. Unenrolled events must clear the
  // same access gates listEvents applies before a row is minted.
  const rows = await tx
    .select({ progress: playerEventProgress, event: events })
    .from(events)
    .leftJoin(
      playerEventProgress,
      and(eq(playerEventProgress.eventId, events.id), eq(playerEventProgress.playerId, player.id))
    )
    .where(and(eq(events.galaxyId, player.galaxyId), eq(events.status, "active"), gt(events.endAt, now)));

  let factions: FactionConfig | null = null;
  for (const { progress: row, event } of rows) {
    if (row && row.status !== "active") continue; // completed/claimed/failed stay put
    if (!row) {
      factions ??= await getFactionConfig(tx as never, player.galaxyId).catch(() => DEFAULT_FACTION_CONFIG);
      if (!canAccess(event, player, factions)) continue;
    }
    const objectives = event.objectives as EventObjective[];
    const current = (row?.progress ?? {}) as Record<string, number>;
    const state = applyActionToProgress(objectives, current, actionType, data);
    const changed = JSON.stringify(state.progress) !== JSON.stringify(current);
    if (!changed) continue;
    const completion = state.allRequiredComplete ? { status: "completed", completedAt: now } : {};
    await tx
      .insert(playerEventProgress)
      .values({
        eventId: event.id,
        playerId: player.id,
        status: "active",
        progress: state.progress,
        ...completion,
      })
      .onConflictDoUpdate({
        target: [playerEventProgress.eventId, playerEventProgress.playerId],
        set: { progress: state.progress, ...completion },
      });
  }
}

/** Claim: rewards pay exactly once, on demand (idempotent). */
export async function claimEvent(
  db: Db,
  input: { playerId: string; eventId: string; progression: ProgressionConfig; xpMultiplier?: number; now?: Date }
): Promise<{ player: PlayerRow; granted: EventRewards; skippedItems: string[] }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new EventError("NOT_IN_GALAXY", "Not in an active season");
    const [row] = await tx
      .select()
      .from(playerEventProgress)
      .where(and(eq(playerEventProgress.playerId, player.id), eq(playerEventProgress.eventId, input.eventId)))
      .for("update");
    if (!row) throw new EventError("NO_SUCH_EVENT", "No such event enrollment");
    if (row.status === "claimed") throw new EventError("ALREADY_CLAIMED", "Rewards already claimed");
    if (row.status !== "completed") throw new EventError("NOT_COMPLETED", "Event objectives are not complete");
    const [event] = await tx.select().from(events).where(eq(events.id, input.eventId));
    // Level band at CLAIM time (#365) — the captain's level when they cash in.
    const rewards = scaledRewards(event!, player.level);

    // Boosters multiply xp/credits at claim — through THE shared read path
    // (domain boosters.ts), the same one every other faucet uses.
    const credits = boostCredits(rewards.credits, player.boosters, now);
    const xpGain = awardXp(
      rewards.xp,
      "missions",
      input.progression,
      input.xpMultiplier ?? 1,
      boosterMultiplier(player.boosters, "xp", now)
    );
    await recordXpDaily(tx as never, {
      galaxyId: player.galaxyId,
      playerId: player.id,
      source: "missions",
      gained: xpGain,
      now,
    });
    const newTurns = turnsAfterGrant(player.turns, rewards.turns, player.maxTurns);

    const inventory = { ...((player.inventory ?? {}) as Record<string, number>) };
    const cosmetics = { ...((player.cosmetics ?? {}) as Record<string, string[]>) };
    const skippedItems: string[] = [];
    for (const grant of rewards.items ?? []) {
      const item = eventItem(grant.itemId);
      if (!item) {
        skippedItems.push(grant.itemId);
        continue;
      }
      if (item.tier === "cosmetic" && item.effect.kind === "cosmetic") {
        const slotKey = `${item.effect.slot}s`;
        const owned = new Set(cosmetics[slotKey] ?? []);
        owned.add(item.effect.value);
        cosmetics[slotKey] = [...owned];
      } else {
        inventory[grant.itemId] = (inventory[grant.itemId] ?? 0) + grant.quantity;
      }
    }

    const standing = { ...((player.standing ?? {}) as Record<string, number>) };
    for (const [faction, delta] of Object.entries(rewards.standing ?? {})) {
      standing[faction] = Math.max(0, (standing[faction] ?? 0) + (delta ?? 0));
    }

    // Season insignia (earn-only flex): the events desk is the ONLY channel
    // for the GM-exclusive insignia. Idempotent; unknown keys are skipped
    // like unknown items (the template validator rejects them upstream).
    if (rewards.insigniaKey) {
      const { grantInsignia, InsigniaError } = await import("./insignia.js");
      try {
        await grantInsignia(tx as never, {
          galaxyId: player.galaxyId,
          playerId: player.id,
          key: rewards.insigniaKey,
          grantedBy: "event",
        });
      } catch (err) {
        if (err instanceof InsigniaError) skippedItems.push(`insignia:${rewards.insigniaKey}`);
        else throw err;
      }
    }

    // Mission completed (missions spec §2): events ARE the missions system,
    // and the claim is the ONE completion path (status guard above makes it
    // exactly-once). Feeds the missions leaderboard, the contractor/taskmaster
    // insignia (50/250) and the "Mission Master" prestige category — all of
    // which read stats.missionsCompleted.
    const stats = { ...((player.stats ?? {}) as Record<string, number>) };
    stats.missionsCompleted = (stats.missionsCompleted ?? 0) + 1;
    // Faction mission completed (factions spec §6 / missions spec §2): the
    // deed counts toward the season's war score at weight ×3.
    if (event!.faction) stats.factionMissions = (stats.factionMissions ?? 0) + 1;

    const newXpTotal = player.xp + xpGain;
    const { levelForXp } = await import("@bbs/domain");
    const [updated] = await tx
      .update(players)
      .set({
        credits: player.credits + credits,
        xp: newXpTotal,
        level: levelForXp(newXpTotal, input.progression.curve),
        turns: newTurns,
        inventory,
        cosmetics,
        standing,
        stats,
        ...(rewards.alignment ? { alignment: applyAlignmentDeed(player.alignment, rewards.alignment) } : {}),
      })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "mission_reward", amount: credits });
    await tx
      .update(playerEventProgress)
      .set({ status: "claimed", claimedAt: now })
      .where(and(eq(playerEventProgress.playerId, player.id), eq(playerEventProgress.eventId, input.eventId)));
    return { player: updated!, granted: { ...rewards, credits, xp: xpGain }, skippedItems };
  });
}

/** Activate a consumable event item from inventory. */
export async function activateEventItem(
  db: Db,
  input: { playerId: string; itemId: string; now?: Date }
): Promise<{ player: PlayerRow; effect: string }> {
  const now = input.now ?? new Date();
  const item = eventItem(input.itemId);
  if (!item) throw new EventError("NO_ITEM", `Unknown item: ${input.itemId}`);
  if (!item.activatable) throw new EventError("NOT_ACTIVATABLE", `${item.name} cannot be activated`);
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new EventError("NOT_IN_GALAXY", "Not in an active season");
    const inventory = { ...((player.inventory ?? {}) as Record<string, number>) };
    if ((inventory[input.itemId] ?? 0) < 1) throw new EventError("NO_ITEM", `No ${item.name} in inventory`);
    inventory[input.itemId] = inventory[input.itemId]! - 1;

    const patch: Record<string, unknown> = { inventory };
    let effect = "";
    if (item.effect.kind === "grantTurns") {
      patch.turns = turnsAfterGrant(player.turns, item.effect.turns, player.maxTurns);
      effect = `+${item.effect.turns} turns (cap-aware)`;
    } else if (item.effect.kind === "booster") {
      patch.boosters = activateBooster(player.boosters, item.effect, now);
      effect = `+${item.effect.pct * 100}% ${item.effect.stat} for ${item.effect.hours}h`;
    } else if (item.effect.kind === "grantInventory") {
      inventory[item.effect.itemKey] = (inventory[item.effect.itemKey] ?? 0) + item.effect.quantity;
      effect = `+${item.effect.quantity} ${item.effect.itemKey}`;
    }
    const [updated] = await tx.update(players).set(patch).where(eq(players.id, player.id)).returning();
    return { player: updated!, effect };
  });
}

/** Lifecycle sweep (rides the tick): activate scheduled, end expired, GC old ended. */
export async function runEventLifecycle(db: Db, galaxyId: string, now = new Date()): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .update(events)
      .set({ status: "active" })
      .where(and(eq(events.galaxyId, galaxyId), eq(events.status, "scheduled"), lte(events.startAt, now)));
    await tx
      .update(events)
      .set({ status: "ended" })
      .where(and(eq(events.galaxyId, galaxyId), eq(events.status, "active"), lte(events.endAt, now)));
    // GC: ended > 2 days → archived (progress rows cascade with event deletion later; keep rows for now).
    await tx
      .update(events)
      .set({ status: "archived" })
      .where(
        and(eq(events.galaxyId, galaxyId), eq(events.status, "ended"), lte(events.endAt, new Date(now.getTime() - 2 * 24 * 3600_000)))
      );
  });
}

/** Equip/unequip a PERMANENT event item (reversible, 3 slots, never consumed). */
export async function setEquippedItem(
  db: Db,
  input: { playerId: string; itemId: string; equip: boolean }
): Promise<{ player: PlayerRow; equipped: string[] }> {
  const item = eventItem(input.itemId);
  if (!item || item.tier !== "permanent") throw new EventError("NOT_ACTIVATABLE", "Only permanent event items equip");
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new EventError("NOT_IN_GALAXY", "Not in an active season");
    const inventory = (player.inventory ?? {}) as Record<string, number>;
    const equipped = [...((player.equippedEventItems ?? []) as string[])];
    if (input.equip) {
      if ((inventory[input.itemId] ?? 0) < 1) throw new EventError("NO_ITEM", `You do not own ${item.name}`);
      if (equipped.includes(input.itemId)) throw new EventError("NOT_ACTIVATABLE", "Already equipped");
      if (equipped.length >= PERMANENT_EQUIP_SLOTS) throw new EventError("NOT_ACTIVATABLE", `All ${PERMANENT_EQUIP_SLOTS} slots are full`);
      equipped.push(input.itemId);
    } else {
      const idx = equipped.indexOf(input.itemId);
      if (idx < 0) throw new EventError("NO_ITEM", "Not equipped");
      equipped.splice(idx, 1);
    }
    const [updated] = await tx.update(players).set({ equippedEventItems: equipped }).where(eq(players.id, player.id)).returning();
    return { player: updated!, equipped };
  });
}
