/**
 * Mercenary retinue contracts (mercenaries & trader-interactions spec §2).
 *
 * One contract per player, hired at a tavern, paid every 4h world tick out of
 * the WALLET (never the bank), and gone the moment a tick can't collect, the
 * 48h cap bites, or the retinue loses a fight it was in.
 *
 * The PvE firewall (§2.4) is NOT in here: `retinueBonusFor` is only ever
 * called from participant-builder sites whose opponent is an NPC.
 */
import { and, eq, sql as dsql } from "drizzle-orm";
import { mercContracts, outboxEvents, players, ports, type Db } from "@bbs/db";
import {
  canHireLine,
  levelForXp,
  meetsMercLevelGate,
  mercFactionForArchetype,
  mercTierDisplayName,
  mercTierOf,
  mercLineOf,
  retinueBonusOf,
  ticksRemaining,
  TURN_COSTS,
  type MercDesertionReason,
  type MercenariesConfig,
  type ProgressionConfig,
} from "@bbs/domain";
import type { PlayerRow } from "./players.js";
import { spendTurns } from "./turns.js";
import { recordCreditFlow } from "@bbs/jobs";

export class MercError extends Error {
  constructor(
    public readonly code:
      | "NOT_IN_GALAXY"
      | "NO_TAVERN"
      | "UNKNOWN_TIER"
      | "ALIGNMENT_BLOCKED"
      | "LEVEL_GATED"
      | "INSUFFICIENT_CREDITS"
      | "NO_CONTRACT",
    message: string
  ) {
    super(message);
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type AnyDb = Tx | Db;

export type MercContractRow = typeof mercContracts.$inferSelect;

export interface RetinueStatus {
  tierKey: string;
  /** Flavor name for the hiring line (§2.2). */
  name: string;
  line: string;
  faction: "federation" | "pirate";
  bonus: number;
  wagePerTick: number;
  ticksPaid: number;
  ticksRemaining: number;
  hiredAt: string;
  lastPaidAt: string | null;
}

/** The player's live contract, or null. */
export async function getMercContract(db: AnyDb, playerId: string): Promise<MercContractRow | null> {
  const [row] = await db.select().from(mercContracts).where(eq(mercContracts.playerId, playerId)).limit(1);
  return row ?? null;
}

/**
 * THE retinue lookup for combat wiring. Call this ONLY where the opposing
 * participant is an NPC — that discipline is the §2.4 PvP firewall.
 */
export async function retinueBonusFor(db: AnyDb, playerId: string, config: MercenariesConfig): Promise<number> {
  const contract = await getMercContract(db, playerId);
  return retinueBonusOf(config, contract?.tierKey);
}

export function toRetinueStatus(row: MercContractRow, config: MercenariesConfig): RetinueStatus | null {
  const tier = mercTierOf(config, row.tierKey);
  if (!tier) return null;
  const faction = row.faction as "federation" | "pirate";
  return {
    tierKey: row.tierKey,
    name: mercTierDisplayName(config, faction, row.tierKey),
    line: mercLineOf(config, faction)?.line ?? "",
    faction,
    bonus: tier.bonus,
    wagePerTick: tier.wagePerTick,
    ticksPaid: row.ticksPaid,
    ticksRemaining: ticksRemaining(config, row.ticksPaid),
    hiredAt: row.hiredAt.toISOString(),
    lastPaidAt: row.lastPaidAt?.toISOString() ?? null,
  };
}

/**
 * Ends a contract and files the private feed note. Shared by desertion
 * (unpaid / expired / defeat) and the voluntary dismiss — one path, so the
 * client only ever learns about a retinue leaving in one shape.
 */
export async function endMercContract(
  tx: AnyDb,
  input: { player: { id: string; galaxyId: string }; tierKey: string; faction: string; reason: MercDesertionReason }
): Promise<void> {
  await tx.delete(mercContracts).where(eq(mercContracts.playerId, input.player.id));
  await tx.insert(outboxEvents).values({
    galaxyId: input.player.galaxyId,
    playerId: input.player.id, // private — a retinue walking out is nobody else's business
    eventType: "MercsDeserted",
    payload: { tierKey: input.tierKey, faction: input.faction, reason: input.reason },
  });
}

/**
 * §2.3 desert-on-loss. Call after a PvE defeat the retinue fought in; escapes
 * and wins are no-ops. Safe to call with no contract.
 */
export async function desertOnLoss(
  tx: AnyDb,
  player: { id: string; galaxyId: string },
  config: MercenariesConfig
): Promise<boolean> {
  if (!config.desertOnLoss) return false;
  const contract = await getMercContract(tx, player.id);
  if (!contract) return false;
  await endMercContract(tx, { player, tierKey: contract.tierKey, faction: contract.faction, reason: "defeat" });
  return true;
}

/** §2.1 hire: 0 turns, credits are the cost, re-hiring replaces with no refund. */
export async function hireRetinue(
  db: Db,
  input: {
    playerId: string;
    tierKey: string;
    config: MercenariesConfig;
    progression: ProgressionConfig;
    turnCost?: number;
    now?: Date;
  }
): Promise<{ player: PlayerRow; status: RetinueStatus; fee: number }> {
  const now = input.now ?? new Date();
  const tier = mercTierOf(input.config, input.tierKey);
  if (!tier) throw new MercError("UNKNOWN_TIER", `No such retinue: ${input.tierKey}`);

  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new MercError("NOT_IN_GALAXY", "Not in an active season");

    // Which line recruits here? The `mercenaries` config owns the map, so a
    // live galaxy's Pirate Haven hires without a market-catalog paste.
    const portRows = await tx
      .select({ archetype: ports.archetype })
      .from(ports)
      .where(and(eq(ports.galaxyId, player.galaxyId), eq(ports.sectorNumber, player.sectorNumber), eq(ports.destroyed, false)));
    let faction: "federation" | "pirate" | null = null;
    for (const row of portRows) {
      const candidate = mercFactionForArchetype(input.config, row.archetype);
      if (candidate) {
        faction = candidate;
        break;
      }
    }
    if (!faction) throw new MercError("NO_TAVERN", "Nobody is recruiting here");

    if (!canHireLine(player.alignment, faction, input.config)) {
      const line = mercLineOf(input.config, faction)?.line ?? faction;
      throw new MercError("ALIGNMENT_BLOCKED", `The ${line} will not sign with someone of your reputation`);
    }
    if (!meetsMercLevelGate(player.xp, tier, input.progression.curve)) {
      throw new MercError(
        "LEVEL_GATED",
        `Requires level ${tier.minLevel} (you are level ${levelForXp(player.xp, input.progression.curve)})`
      );
    }
    if (player.credits < tier.hireFee) {
      throw new MercError("INSUFFICIENT_CREDITS", `Signing on costs ${tier.hireFee} credits`);
    }

    const turnFields = await spendTurns(tx, player, input.turnCost ?? TURN_COSTS.mercHire, now);
    // Credits move as a SQL DELTA — never a whole-row snapshot (v2.0.8).
    const [updated] = await tx
      .update(players)
      .set({ ...turnFields, credits: dsql`${players.credits} - ${tier.hireFee}` })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "merc_hire", amount: tier.hireFee, now });

    // Re-hiring replaces the standing contract (no refund) — the primary key
    // makes that an upsert instead of a delete/insert race.
    const [row] = await tx
      .insert(mercContracts)
      .values({
        playerId: player.id,
        galaxyId: player.galaxyId,
        tierKey: input.tierKey,
        faction,
        hiredAt: now,
        ticksPaid: 0,
        lastPaidAt: null,
      })
      .onConflictDoUpdate({
        target: mercContracts.playerId,
        set: { tierKey: input.tierKey, faction, hiredAt: now, ticksPaid: 0, lastPaidAt: null, galaxyId: player.galaxyId },
      })
      .returning();

    return { player: updated!, status: toRetinueStatus(row!, input.config)!, fee: tier.hireFee };
  });
}

/** §2.1 dismiss: ends the contract early. No refund — they were paid to show up. */
export async function dismissRetinue(db: Db, input: { playerId: string }): Promise<{ dismissed: true }> {
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new MercError("NOT_IN_GALAXY", "Not in an active season");
    const contract = await getMercContract(tx, player.id);
    if (!contract) throw new MercError("NO_CONTRACT", "You have no retinue under contract");
    await endMercContract(tx, {
      player,
      tierKey: contract.tierKey,
      faction: contract.faction,
      reason: "dismissed",
    });
    return { dismissed: true as const };
  });
}
