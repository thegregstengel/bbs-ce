/**
 * #364 lawful port stakes — "the silent partner".
 *
 * A lawful captain (personal alignment in the Federation band — factionSideOf)
 * docked at a capturable, non-underworld port that no pirate holds buys a
 * stake: the price is BURNED (credit sink `port_stake`) and the stake draws
 * its share of the port's levy every 4h tick (processPortUpkeep in @bbs/jobs —
 * the dividend is carved out of the holder's levy, never minted on top).
 *
 * A pirate-side capture or a raze wipes every stake on the port with no
 * refund; a lawful/neutral capture, release, or delinquency revert keeps them.
 * `wipePortStakes` is called from capturePort / razePort in the same
 * transaction and tells each stakeholder privately (`PortStakeWiped`).
 */
import { and, eq, sql as dsql } from "drizzle-orm";
import { corps, outboxEvents, players, ports, portStakes, type Db } from "@bbs/db";
import {
  PORT_STAKE_BLOCK_MESSAGES,
  PORT_TICKS_PER_DAY,
  factionSideOf,
  isPirateSideAct,
  portLevyPerTick,
  portStakeBlock,
  portStakeDividend,
  portStakePrice,
  toCorpAlignment,
  type CaptureConfig,
  type PortStakeBlock,
} from "@bbs/domain";
import { recordCreditFlow } from "@bbs/jobs";
import { getFactionConfig } from "./config.js";
import { CaptureError, stockValueOf } from "./capture.js";
import type { PlayerRow } from "./players.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type PortRow = typeof ports.$inferSelect;

export class PortStakeError extends Error {
  constructor(
    public readonly code: PortStakeBlock | "INSUFFICIENT_CREDITS",
    message: string
  ) {
    super(message);
  }
}

const BP = 10_000;
const toBp = (share: number) => Math.max(1, Math.min(BP, Math.round(share * BP)));

/** Is the port held for the pirate side — a pirate-bannered corp, or taken by a captain in the pirate band? */
async function isPirateHeld(tx: Tx | Db, port: PortRow, factions: Awaited<ReturnType<typeof getFactionConfig>>): Promise<boolean> {
  if (!port.ownerCorpId) return false;
  const [corp] = await tx.select({ alignment: corps.alignment }).from(corps).where(eq(corps.id, port.ownerCorpId)).limit(1);
  let captorSide: ReturnType<typeof factionSideOf> = "neutral";
  if (port.capturedByPlayerId) {
    const [captor] = await tx
      .select({ alignment: players.alignment })
      .from(players)
      .where(eq(players.id, port.capturedByPlayerId))
      .limit(1);
    if (captor) captorSide = factionSideOf(captor.alignment, factions);
  }
  return isPirateSideAct(captorSide, corp ? toCorpAlignment(corp.alignment) : null);
}

async function loadDockedPort(tx: Tx | Db, player: PlayerRow, portId: string, lock: boolean): Promise<PortRow> {
  const q = tx
    .select()
    .from(ports)
    .where(and(eq(ports.id, portId), eq(ports.galaxyId, player.galaxyId)));
  const [port] = lock ? await q.for("update") : await q.limit(1);
  if (!port || port.destroyed) throw new CaptureError("NO_SUCH_PORT", "No such port");
  if (port.sectorNumber !== player.sectorNumber) throw new CaptureError("NO_SUCH_PORT", "You must be at the port");
  return port;
}

async function stakeCounts(tx: Tx | Db, portId: string, playerId: string) {
  const [portRow] = await tx
    .select({ n: dsql<number>`count(*)::int` })
    .from(portStakes)
    .where(eq(portStakes.portId, portId));
  const [playerRow] = await tx
    .select({ n: dsql<number>`count(*)::int` })
    .from(portStakes)
    .where(eq(portStakes.playerId, playerId));
  const [mine] = await tx
    .select()
    .from(portStakes)
    .where(and(eq(portStakes.portId, portId), eq(portStakes.playerId, playerId)))
    .limit(1);
  return { portStakes: portRow?.n ?? 0, playerStakes: playerRow?.n ?? 0, mine: mine ?? null };
}

export interface PortStakeQuote {
  portId: string;
  /** Null = the viewer can buy (credits aside). */
  block: PortStakeBlock | null;
  blockReason: string | null;
  lawful: boolean;
  price: number;
  /** Fraction of the port's levy one stake draws (0.1 = 10%). */
  levyShare: number;
  levyPerTick: number;
  dividendPerTick: number;
  dividendPerDay: number;
  stakes: { count: number; max: number };
  myStakes: { count: number; max: number };
  myStake: { price: number; levyShare: number; dividendsEarned: number; dividendPerDay: number; createdAt: string } | null;
}

/** The "Buy a stake" card for the port you're docked at. */
export async function portStakeQuote(
  db: Db,
  input: { playerId: string; portId: string; config: CaptureConfig }
): Promise<PortStakeQuote> {
  const { config } = input;
  const [player] = await db.select().from(players).where(eq(players.id, input.playerId)).limit(1);
  if (!player || player.leftAt) throw new CaptureError("NOT_IN_GALAXY", "Not in an active season");
  const port = await loadDockedPort(db, player, input.portId, false);
  const factions = await getFactionConfig(db as never, player.galaxyId);
  const side = factionSideOf(player.alignment, factions);
  const stockValue = await stockValueOf(db, port.id);
  const levy = portLevyPerTick(config, stockValue);
  const counts = await stakeCounts(db, port.id, player.id);
  const block = portStakeBlock(config, {
    playerSide: side,
    archetype: port.archetype,
    pirateHeld: await isPirateHeld(db, port, factions),
    alreadyStaked: !!counts.mine,
    portStakes: counts.portStakes,
    playerStakes: counts.playerStakes,
  });
  const dividendPerTick = portStakeDividend(levy, config.stakeLevyShare);
  const mine = counts.mine;
  return {
    portId: port.id,
    block,
    blockReason: block ? PORT_STAKE_BLOCK_MESSAGES[block] : null,
    lawful: side === "federation",
    price: portStakePrice(config, stockValue),
    levyShare: config.stakeLevyShare,
    levyPerTick: levy,
    dividendPerTick,
    dividendPerDay: dividendPerTick * PORT_TICKS_PER_DAY,
    stakes: { count: counts.portStakes, max: config.maxStakesPerPort },
    myStakes: { count: counts.playerStakes, max: config.maxStakesPerPlayer },
    myStake: mine
      ? {
          price: mine.price,
          levyShare: mine.shareBp / BP,
          dividendsEarned: mine.dividendsEarned,
          dividendPerDay: portStakeDividend(levy, mine.shareBp / BP) * PORT_TICKS_PER_DAY,
          createdAt: mine.createdAt.toISOString(),
        }
      : null,
  };
}

/** Buy a silent-partner stake in the port you're docked at. The price is burned. */
export async function buyPortStake(
  db: Db,
  input: { playerId: string; portId: string; config: CaptureConfig; now?: Date }
): Promise<{ player: PlayerRow; price: number; levyShare: number; dividendPerDay: number }> {
  const now = input.now ?? new Date();
  const { config } = input;
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new CaptureError("NOT_IN_GALAXY", "Not in an active season");
    // The port row lock serializes concurrent buyers, so the per-port cap holds.
    const port = await loadDockedPort(tx, player, input.portId, true);
    const factions = await getFactionConfig(tx as never, player.galaxyId);
    const counts = await stakeCounts(tx, port.id, player.id);
    const block = portStakeBlock(config, {
      playerSide: factionSideOf(player.alignment, factions),
      archetype: port.archetype,
      pirateHeld: await isPirateHeld(tx, port, factions),
      alreadyStaked: !!counts.mine,
      portStakes: counts.portStakes,
      playerStakes: counts.playerStakes,
    });
    if (block) throw new PortStakeError(block, PORT_STAKE_BLOCK_MESSAGES[block]);
    const stockValue = await stockValueOf(tx, port.id);
    const price = portStakePrice(config, stockValue);
    if (player.credits < price) {
      throw new PortStakeError("INSUFFICIENT_CREDITS", `A stake in ${port.name} costs ${price.toLocaleString()} credits`);
    }
    const [updated] = await tx
      .update(players)
      .set({ credits: player.credits - price })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "port_stake", amount: price, now });
    const shareBp = toBp(config.stakeLevyShare);
    await tx.insert(portStakes).values({
      galaxyId: player.galaxyId,
      portId: port.id,
      playerId: player.id,
      price,
      shareBp,
      createdAt: now,
    });
    const levy = portLevyPerTick(config, stockValue);
    return {
      player: updated!,
      price,
      levyShare: shareBp / BP,
      dividendPerDay: portStakeDividend(levy, shareBp / BP) * PORT_TICKS_PER_DAY,
    };
  });
}

export interface MyPortStake {
  portId: string;
  portName: string;
  sectorNumber: number;
  archetype: string;
  heldBy: string | null;
  price: number;
  levyShare: number;
  dividendsEarned: number;
  dividendPerDay: number;
  lastDividendAt: string | null;
  createdAt: string;
}

/** The captain's stakes with what each has paid so far (Ship screen "My stakes"). */
export async function myPortStakes(
  db: Db,
  input: { playerId: string; config: CaptureConfig }
): Promise<{ stakes: MyPortStake[]; totalDividends: number; totalInvested: number; max: number }> {
  const rows = await db
    .select({
      stake: portStakes,
      portName: ports.name,
      sectorNumber: ports.sectorNumber,
      archetype: ports.archetype,
      heldBy: ports.ownerCorpName,
      ownerCorpId: ports.ownerCorpId,
    })
    .from(portStakes)
    .innerJoin(ports, eq(ports.id, portStakes.portId))
    .where(eq(portStakes.playerId, input.playerId))
    .orderBy(portStakes.createdAt);
  const stakes: MyPortStake[] = [];
  for (const r of rows) {
    const levy = portLevyPerTick(input.config, await stockValueOf(db, r.stake.portId));
    stakes.push({
      portId: r.stake.portId,
      portName: r.portName,
      sectorNumber: r.sectorNumber,
      archetype: r.archetype,
      heldBy: r.ownerCorpId ? (r.heldBy ?? "a corporation") : null,
      price: r.stake.price,
      levyShare: r.stake.shareBp / BP,
      dividendsEarned: r.stake.dividendsEarned,
      dividendPerDay: portStakeDividend(levy, r.stake.shareBp / BP) * PORT_TICKS_PER_DAY,
      lastDividendAt: r.stake.lastDividendAt?.toISOString() ?? null,
      createdAt: r.stake.createdAt.toISOString(),
    });
  }
  return {
    stakes,
    totalDividends: stakes.reduce((a, s) => a + s.dividendsEarned, 0),
    totalInvested: stakes.reduce((a, s) => a + s.price, 0),
    max: input.config.maxStakesPerPlayer,
  };
}

/**
 * A pirate-side capture or a raze wipes every stake on the port with no refund
 * (the price was burned at purchase; nothing moves now). Each stakeholder gets
 * a private `PortStakeWiped` story in the same transaction as the act.
 */
export async function wipePortStakes(
  tx: Tx,
  input: {
    galaxyId: string;
    port: { id: string; name: string; sectorNumber: number };
    reason: "captured" | "razed";
    byHandle: string;
    corpName?: string | null;
  }
): Promise<number> {
  const wiped = await tx
    .delete(portStakes)
    .where(eq(portStakes.portId, input.port.id))
    .returning({ playerId: portStakes.playerId, price: portStakes.price, dividendsEarned: portStakes.dividendsEarned });
  for (const w of wiped) {
    await tx.insert(outboxEvents).values({
      galaxyId: input.galaxyId,
      playerId: w.playerId,
      eventType: "PortStakeWiped",
      payload: {
        portId: input.port.id,
        portName: input.port.name,
        sectorNumber: input.port.sectorNumber,
        reason: input.reason,
        byHandle: input.byHandle,
        corpName: input.corpName ?? null,
        price: w.price,
        dividendsEarned: w.dividendsEarned,
      },
    });
  }
  return wiped.length;
}

