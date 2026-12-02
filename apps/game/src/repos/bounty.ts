/**
 * Bounty repository — conflict spec §7 + walkthrough item 18. Player-posted
 * escrow (10% fee, 7-day expiry with lazy refunds), faction heat that scales
 * with √kills and COOLS one offence per day without a new one (#415 — the
 * warrant shrinks with it and lapses at zero), collection on PvP wins (inside
 * the combat transaction), payoff at the issuing registry.
 *
 * Two-step faction redemption (v1 restored, 2026-07-14): a PvP win converts
 * FACTION bounties into bounty_claims rows instead of cash. Claims never
 * expire and are redeemed in person at the issuing faction's registry —
 * Federation at the Sector 0 stardock, Syndicate at the pirate haven.
 * Player-posted bounties still pay the collector at the kill, unchanged.
 */
import { and, eq, inArray, isNotNull, isNull, lte, sql as dsql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { bounties, bountyClaims, outboxEvents, players, ports, type Db } from "@bbs/db";
import {
  boostCredits,
  factionBountyAmount,
  factionHeatCount,
  factionShootsOnSight,
  offenceHeatPatch,
  postCost,
  settledHeatPatch,
  REGISTRY_ARCHETYPES,
  type BountyConfig,
  type FactionBountySource,
  type MarketCatalog,
} from "@bbs/domain";
import type { PlayerRow } from "./players.js";
import { assertDockedForMutation } from "./docking.js";
import { archetypesWithService } from "./portServices.js";
import { dispatchEventAction } from "./events.js";
import { getBountyConfig, lapseDecayedWarrants, recordCreditFlow, warrantAmountNow } from "@bbs/jobs";

export class BountyError extends Error {
  constructor(
    public readonly code:
      | "NOT_IN_GALAXY"
      | "NO_OFFICE"
      | "BAD_TARGET"
      | "BAD_AMOUNT"
      | "INSUFFICIENT_CREDITS"
      | "NO_BOUNTY"
      | "NOT_AT_REGISTRY",
    message: string
  ) {
    super(message);
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Claim factions (bounty source 'pirate_syndicate' issues 'pirate' claims). */
export type ClaimFaction = "federation" | "pirate";

/**
 * Each faction's registry lives at its starport. ONE copy in @bbs/domain —
 * the client's starport floor plan needs the same answer, and when the two
 * were separate the client drew a bounty board at every starport.
 */
const REGISTRY_ARCHETYPE: Record<ClaimFaction, string> = REGISTRY_ARCHETYPES;

export const REGISTRY_LABEL: Record<ClaimFaction, string> = {
  federation: "the Federation Registry at Stardock",
  pirate: "the Syndicate Registry at the Pirate Haven",
};

/** A claim earned on a win, as surfaced to the combat recap. */
export interface EarnedClaim {
  faction: ClaimFaction;
  amount: number;
  /** Where to redeem it (null only if the registry port is gone). */
  registrySector: number | null;
}

/**
 * The faction's registry sector, found via the ports table archetype (never
 * a hardcoded sector number — world patches may move a starport).
 */
export async function registrySector(tx: Tx | Db, galaxyId: string, faction: ClaimFaction): Promise<number | null> {
  const [row] = await tx
    .select({ sectorNumber: ports.sectorNumber })
    .from(ports)
    .where(and(eq(ports.galaxyId, galaxyId), eq(ports.archetype, REGISTRY_ARCHETYPE[faction]), eq(ports.destroyed, false)))
    .limit(1);
  return row?.sectorNumber ?? null;
}

/**
 * A bounty office is a REGISTRY, and the registries are the two faction
 * capitals — the same two `REGISTRY_ARCHETYPE` already names for redeeming
 * claims in person.
 *
 * This used to gate on the `banking` SERVICE, which is a different question
 * with a different answer: four archetypes bank (stardock, federation,
 * pirate_haven, merchant_exchange), so the Merchant Exchange had a working
 * bounty office the blessed floor plan says it must not have, and so did
 * plain Federation ports. The domain test even comments "no bounty office"
 * while only asserting the absence of a tavern, so it passed while the thing
 * it described was false.
 *
 * Deliberately NOT a new `bounty` service key: a stored `port_archetypes` row
 * predates any key we add, so until every live galaxy took a console paste
 * NOBODY would have an office anywhere. Keying off the archetype constant
 * that already exists needs no config change and cannot regress a live season.
 */
async function requireOffice(tx: Tx | Db, player: PlayerRow, market: MarketCatalog): Promise<void> {
  void market;
  const registries = Object.values(REGISTRY_ARCHETYPE);
  const rows = await tx
    .select({ archetype: ports.archetype })
    .from(ports)
    .where(and(eq(ports.galaxyId, player.galaxyId), eq(ports.sectorNumber, player.sectorNumber), eq(ports.destroyed, false)));
  if (!rows.some((r) => registries.includes(r.archetype))) {
    throw new BountyError("NO_OFFICE", "No bounty office in this sector");
  }
}

/** The galaxy's bounty config, or null when none is seeded (decay then simply doesn't run). */
async function bountyConfigOrNull(tx: Tx | Db, galaxyId: string): Promise<BountyConfig | null> {
  try {
    return await getBountyConfig(tx as unknown as Db, galaxyId);
  } catch {
    return null;
  }
}

/**
 * Lazy expiry sweep for a galaxy: expired player bounties refund their
 * poster; faction warrants whose heat has cooled to zero lapse (#415).
 * `targetPlayerId` scopes the lapse leg to one head.
 */
async function sweepExpired(tx: Tx, galaxyId: string, now: Date, targetPlayerId?: string): Promise<void> {
  const config = await bountyConfigOrNull(tx, galaxyId);
  if (config) await lapseDecayedWarrants(tx, { galaxyId, config, now, ...(targetPlayerId ? { targetPlayerId } : {}) });
  const expired = await tx
    .select()
    .from(bounties)
    .where(
      and(eq(bounties.galaxyId, galaxyId), eq(bounties.status, "active"), isNotNull(bounties.expiresAt), lte(bounties.expiresAt, now))
    )
    .for("update");
  for (const bounty of expired) {
    await tx.update(bounties).set({ status: "expired", resolvedAt: now }).where(eq(bounties.id, bounty.id));
    if (bounty.source === "player" && bounty.postedByPlayerId) {
      // ledger-exempt: an expired player bounty refunds its escrow to the poster (transfer).
      await tx
        .update(players)
        .set({ credits: dsql`${players.credits} + ${bounty.amount}` })
        .where(eq(players.id, bounty.postedByPlayerId));
    }
  }
}

export async function postBounty(
  db: Db,
  input: { playerId: string; targetPlayerId: string; amount: number; config: BountyConfig; market: MarketCatalog; now?: Date }
): Promise<{ player: PlayerRow; total: number }> {
  const now = input.now ?? new Date();
  const { config } = input;
  if (!Number.isInteger(input.amount) || input.amount < config.postMin || input.amount > config.postMax) {
    throw new BountyError("BAD_AMOUNT", `Bounties run ${config.postMin}-${config.postMax} credits`);
  }
  // Docking gate + arrest flow (factions §4/§14).
  await assertDockedForMutation(db, { playerId: input.playerId });
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new BountyError("NOT_IN_GALAXY", "Not in an active season");
    if (input.targetPlayerId === player.id) throw new BountyError("BAD_TARGET", "You cannot post a bounty on yourself");
    await requireOffice(tx, player, input.market);

    const [target] = await tx.select().from(players).where(eq(players.id, input.targetPlayerId)).limit(1);
    if (!target || target.leftAt || target.galaxyId !== player.galaxyId) {
      throw new BountyError("BAD_TARGET", "No such player in this galaxy");
    }

    const total = postCost(config, input.amount);
    if (player.credits < total) throw new BountyError("INSUFFICIENT_CREDITS", `Posting costs ${total} credits (10% fee)`);

    await tx.insert(bounties).values({
      galaxyId: player.galaxyId,
      targetPlayerId: target.id,
      source: "player",
      postedByPlayerId: player.id,
      amount: input.amount,
      expiresAt: new Date(now.getTime() + config.postExpiryDays * 86_400_000),
    });
    const [updated] = await tx
      .update(players)
      .set({ credits: player.credits - total })
      .where(eq(players.id, player.id))
      .returning();
    // The fee burns; the bounty itself is escrow (a transfer, paid out or refunded later).
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "bounty_post_fee", amount: total - input.amount, now });
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "BountyPosted",
      payload: { targetPlayerId: target.id, amount: input.amount },
    });
    return { player: updated!, total };
  });
}

/**
 * Collect every live bounty on the loser — call INSIDE the combat tx on a
 * PvP win. Player-posted bounties pay cash (returned as `credits` — the
 * caller writes the winner's wallet). FACTION bounties become bounty_claims
 * rows instead: redeem in person at the issuing registry (item 18).
 */
export async function collectBountiesOnWin(
  tx: Tx,
  input: { galaxyId: string; loserPlayerId: string; loserHandle: string; winnerPlayerId: string; now: Date }
): Promise<{ credits: number; claims: EarnedClaim[]; heads: number }> {
  await sweepExpired(tx, input.galaxyId, input.now, input.loserPlayerId);
  const config = await bountyConfigOrNull(tx, input.galaxyId);
  const [loser] = await tx.select({ stats: players.stats }).from(players).where(eq(players.id, input.loserPlayerId));
  const live = await tx
    .select()
    .from(bounties)
    .where(and(eq(bounties.galaxyId, input.galaxyId), eq(bounties.targetPlayerId, input.loserPlayerId), eq(bounties.status, "active")))
    .for("update");
  // You can't collect a bounty you posted (v1) — those stay live.
  const collectable = live.filter((b) => b.postedByPlayerId !== input.winnerPlayerId);
  let credits = 0;
  const claims: EarnedClaim[] = [];
  for (const bounty of collectable) {
    await tx
      .update(bounties)
      .set({ status: "collected", collectedByPlayerId: input.winnerPlayerId, resolvedAt: input.now })
      .where(eq(bounties.id, bounty.id));
    if (bounty.source === "player") {
      credits += bounty.amount;
      continue;
    }
    // A faction warrant pays what it is worth NOW — heat has been cooling
    // since the last offence (#415); the row keeps the face amount.
    const amount = config ? warrantAmountNow(config, bounty, loser?.stats, input.now) : bounty.amount;
    const faction: ClaimFaction = bounty.source === "federation" ? "federation" : "pirate";
    await tx.insert(bountyClaims).values({
      galaxyId: input.galaxyId,
      hunterPlayerId: input.winnerPlayerId,
      faction,
      amount,
      sourcePlayerId: input.loserPlayerId,
      sourceHandle: input.loserHandle,
      createdAt: input.now,
    });
    claims.push({ faction, amount, registrySector: await registrySector(tx, input.galaxyId, faction) });
  }
  const total = credits + claims.reduce((sum, c) => sum + c.amount, 0);
  if (total > 0) {
    // Events: each collected head counts once at the WIN (spec: bounty_collected,
    // count semantics) — redemption later just cashes the claim, no re-count.
    const [winner] = await tx.select().from(players).where(eq(players.id, input.winnerPlayerId));
    if (winner) await dispatchEventAction(tx, winner, "bounty_collected", { amount: total }, input.now);
  }
  return { credits, claims, heads: collectable.length };
}

/**
 * Redeem ALL of one faction's unredeemed claims, in person (item 18): the
 * player must be in the issuing faction's registry sector. Pays the wallet,
 * stamps redeemedAt, emits a private feed event. Costs 0 turns. Idempotent —
 * with nothing to redeem it pays nothing.
 */
export async function redeemClaims(
  db: Db,
  input: { playerId: string; faction: ClaimFaction; now?: Date }
): Promise<{ player: PlayerRow; paid: number; count: number }> {
  const now = input.now ?? new Date();
  // Docking gate + arrest flow (factions §4/§14).
  await assertDockedForMutation(db, { playerId: input.playerId });
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new BountyError("NOT_IN_GALAXY", "Not in an active season");
    const registry = await registrySector(tx, player.galaxyId, input.faction);
    if (registry === null || player.sectorNumber !== registry) {
      throw new BountyError(
        "NOT_AT_REGISTRY",
        `Redeem these claims in person at ${REGISTRY_LABEL[input.faction]}${registry !== null ? ` (sector ${registry})` : ""}`
      );
    }
    const open = await tx
      .select()
      .from(bountyClaims)
      .where(
        and(
          eq(bountyClaims.galaxyId, player.galaxyId),
          eq(bountyClaims.hunterPlayerId, player.id),
          eq(bountyClaims.faction, input.faction),
          isNull(bountyClaims.redeemedAt)
        )
      )
      .for("update");
    if (open.length === 0) return { player, paid: 0, count: 0 };

    // Credit Booster: faction registries pay the claim (game money), so it
    // boosts — player-posted cash at the kill is a transfer and does not.
    const paid = boostCredits(open.reduce((sum, c) => sum + c.amount, 0), player.boosters, now);
    await tx
      .update(bountyClaims)
      .set({ redeemedAt: now })
      .where(inArray(bountyClaims.id, open.map((c) => c.id)));
    // Bounty Hunters leaderboard (guide §19): faction bounty credits count
    // when REDEEMED (the head itself counted at the win).
    const stats = { ...(player.stats as Record<string, number>) };
    stats.totalBountyCreditsEarned = (stats.totalBountyCreditsEarned ?? 0) + paid;
    // Per-faction redemption count — the Writ of the Council epic ladder
    // reads federationClaimsRedeemed (its pirate mirror is tracked for parity).
    const redeemedKey = input.faction === "federation" ? "federationClaimsRedeemed" : "pirateClaimsRedeemed";
    stats[redeemedKey] = (stats[redeemedKey] ?? 0) + open.length;
    const [updated] = await tx
      .update(players)
      .set({ credits: dsql`${players.credits} + ${paid}`, stats })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "faction_bounty", amount: paid, now });
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id, // private: the hunter's own feed
      eventType: "BountyClaimsRedeemed",
      payload: { faction: input.faction, amount: paid, count: open.length },
    });
    // …and the PUBLIC sibling (gap #25): v1 made bounty collection galaxy
    // news and v2 kept it entirely private, so the one moment a hunter's
    // work becomes visible was invisible.
    //
    // A sibling rather than flipping the row above, because the two lines
    // are not the same line: the receipt names the exact payout, and exact
    // wealth stays off the public wire (the rule the leaderboard projection
    // enforces too). The galaxy gets the headline — who, how many heads,
    // which registry — and never the number. The hunter reading both is the
    // same pairing PvP already ships (private CombatResolved + public
    // PvpBattleReported).
    //
    // No coalescing gate: redeemClaims already cashes a faction's whole
    // ledger in one call, so the ceiling is two rows per trip to a registry.
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: null, // public galaxy lane
      eventType: "BountyClaimsPaidOut",
      // `playerId` in the PAYLOAD (never `corpId` — that would confine a
      // galaxy-wide story to the corp lane in live.ts).
      payload: {
        playerId: player.id,
        handle: player.handle,
        faction: input.faction,
        count: open.length,
        sectorNumber: registry,
      },
    });
    return { player: updated!, paid, count: open.length };
  });
}

/** A player's unredeemed claims, grouped per faction, with redeem-here gating. */
export async function listOpenClaims(
  db: Db,
  player: PlayerRow
): Promise<
  Array<{ faction: ClaimFaction; total: number; count: number; registrySector: number | null; redeemableHere: boolean }>
> {
  const open = await db
    .select()
    .from(bountyClaims)
    .where(
      and(eq(bountyClaims.galaxyId, player.galaxyId), eq(bountyClaims.hunterPlayerId, player.id), isNull(bountyClaims.redeemedAt))
    );
  const out: Array<{ faction: ClaimFaction; total: number; count: number; registrySector: number | null; redeemableHere: boolean }> = [];
  for (const faction of ["federation", "pirate"] as const) {
    const mine = open.filter((c) => c.faction === faction);
    if (mine.length === 0) continue;
    const registry = await registrySector(db, player.galaxyId, faction);
    out.push({
      faction,
      total: mine.reduce((sum, c) => sum + c.amount, 0),
      count: mine.length,
      registrySector: registry,
      redeemableHere: registry !== null && player.sectorNumber === registry,
    });
  }
  return out;
}

/** Faction heat on an NPC kill — call INSIDE the killing tx. Returns the new stats patch. */
export async function applyFactionHeat(
  tx: Tx,
  input: { killer: PlayerRow; killerStats: Record<string, number>; npcType: string; tier: number; config: BountyConfig; now: Date }
): Promise<{ statsPatch: Record<string, number>; bountySource: string | null }> {
  const source = input.npcType === "PATROL" ? "federation" : input.npcType === "PIRATE" ? "pirate_syndicate" : null;
  if (!source) return { statsPatch: {}, bountySource: null };

  const counterKey = source === "federation" ? "federationKills" : "pirateKills";
  const kills = (input.killerStats[counterKey] ?? 0) + 1;
  // Heat cools between offences (#415): fold the decay so far into the
  // settled baseline and restart the clock, THEN count this offence.
  const decayPatch = offenceHeatPatch(input.config, input.killerStats, source, input.now.getTime());
  // §7's √-stacking counts EVERY offence the faction holds against you — for
  // the Federation that now includes lane robberies (traders spec §5.3).
  const amount = factionBountyAmount(
    input.config,
    input.tier,
    factionHeatCount({ ...input.killerStats, ...decayPatch, [counterKey]: kills }, source)
  );

  await tx
    .insert(bounties)
    .values({
      galaxyId: input.killer.galaxyId,
      targetPlayerId: input.killer.id,
      source,
      amount,
      expiresAt: null,
    })
    .onConflictDoUpdate({
      target: [bounties.galaxyId, bounties.targetPlayerId, bounties.source],
      targetWhere: dsql`status = 'active' and source != 'player'`,
      set: { amount, createdAt: input.now },
    });
  return { statsPatch: { ...decayPatch, [counterKey]: kills }, bountySource: source };
}

/**
 * Trader-robbery heat (traders spec §5.3): robbing the shipping lanes stacks
 * onto the SAME Federation board as patrol kills, through the same √ formula.
 * Call INSIDE the robbery tx; returns the stats patch the caller folds into
 * its single player write.
 */
export async function applyTraderRobberyHeat(
  tx: Tx,
  input: {
    robber: { id: string; galaxyId: string };
    robberStats: Record<string, number>;
    tier: number;
    increment: number;
    config: BountyConfig;
    now: Date;
  }
): Promise<{ statsPatch: Record<string, number>; amount: number }> {
  if (input.increment <= 0) return { statsPatch: {}, amount: 0 };
  const source: FactionBountySource = "federation";
  const robberies = (input.robberStats.traderRobberies ?? 0) + input.increment;
  const decayPatch = offenceHeatPatch(input.config, input.robberStats, source, input.now.getTime()); // #415
  const amount = factionBountyAmount(
    input.config,
    input.tier,
    factionHeatCount({ ...input.robberStats, ...decayPatch, traderRobberies: robberies }, source)
  );
  await tx
    .insert(bounties)
    .values({ galaxyId: input.robber.galaxyId, targetPlayerId: input.robber.id, source, amount, expiresAt: null })
    .onConflictDoUpdate({
      target: [bounties.galaxyId, bounties.targetPlayerId, bounties.source],
      targetWhere: dsql`status = 'active' and source != 'player'`,
      set: { amount, createdAt: input.now },
    });
  return { statsPatch: { ...decayPatch, traderRobberies: robberies }, amount };
}

/** Bounty source → the claim faction whose registry issued it. */
const SOURCE_FACTION: Record<"federation" | "pirate_syndicate", ClaimFaction> = {
  federation: "federation",
  pirate_syndicate: "pirate",
};

/**
 * Pay off your own faction heat — in person, at the ISSUING faction's
 * registry (federation → Stardock, syndicate → the Pirate Haven), the same
 * registry rule redeemClaims uses. Docking-gated like every port service,
 * except that the faction being paid waives both its arrest leg (the payoff
 * IS the settlement) and its alignment gate — surrender at the registry
 * (#410). Other capitals' gates still apply.
 */
export async function payoffBounty(
  db: Db,
  input: { playerId: string; source: "federation" | "pirate_syndicate"; config: BountyConfig; market: MarketCatalog; now?: Date }
): Promise<{ player: PlayerRow; paid: number }> {
  const now = input.now ?? new Date();
  const faction = SOURCE_FACTION[input.source];
  // Docking gate + arrest flow (factions §4/§14).
  await assertDockedForMutation(db, { playerId: input.playerId, settling: faction, now });
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new BountyError("NOT_IN_GALAXY", "Not in an active season");
    const registry = await registrySector(tx, player.galaxyId, faction);
    if (registry === null || player.sectorNumber !== registry) {
      throw new BountyError(
        "NOT_AT_REGISTRY",
        `Settle this warrant in person at ${REGISTRY_LABEL[faction]}${registry !== null ? ` (sector ${registry})` : ""}`
      );
    }

    // A warrant whose heat has cooled to zero has lapsed (#415) — nothing to pay.
    await lapseDecayedWarrants(tx, { galaxyId: player.galaxyId, config: input.config, now, targetPlayerId: player.id });
    const [bounty] = await tx
      .select()
      .from(bounties)
      .where(
        and(
          eq(bounties.galaxyId, player.galaxyId),
          eq(bounties.targetPlayerId, player.id),
          eq(bounties.source, input.source),
          eq(bounties.status, "active")
        )
      )
      .for("update");
    if (!bounty) throw new BountyError("NO_BOUNTY", "No such bounty on your head");
    // What it's worth NOW: heat has been cooling since the last offence.
    const owed = warrantAmountNow(input.config, bounty, player.stats, now);
    if (player.credits < owed) throw new BountyError("INSUFFICIENT_CREDITS", `Paying it off costs ${owed}`);

    await tx.update(bounties).set({ status: "paid_off", resolvedAt: now }).where(eq(bounties.id, bounty.id));
    // Settling clears the slate (#411): the next offence posts a first-kill
    // bounty, not √(every kill this season).
    const stats = (player.stats ?? {}) as Record<string, number>;
    const [updated] = await tx
      .update(players)
      .set({ credits: player.credits - owed, stats: { ...stats, ...settledHeatPatch(stats, input.source) } })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "bounty_payoff", amount: owed, now });
    return { player: updated!, paid: owed };
  });
}

/** The board: live bounties in the galaxy (lazy expiry runs first). */
export async function listBounties(db: Db, galaxyId: string, now = new Date()) {
  await db.transaction((tx) => sweepExpired(tx, galaxyId, now));
  const config = await bountyConfigOrNull(db, galaxyId);
  const posters = alias(players, "posters");
  const rows = await db
    .select({
      id: bounties.id,
      targetPlayerId: bounties.targetPlayerId,
      targetHandle: players.handle,
      source: bounties.source,
      postedByPlayerId: bounties.postedByPlayerId,
      posterHandle: posters.handle,
      amount: bounties.amount,
      expiresAt: bounties.expiresAt,
      targetStats: players.stats,
    })
    .from(bounties)
    .innerJoin(players, eq(players.id, bounties.targetPlayerId))
    .leftJoin(posters, eq(posters.id, bounties.postedByPlayerId))
    .where(and(eq(bounties.galaxyId, galaxyId), eq(bounties.status, "active")));
  // Faction warrants read at their cooled value (#415); the sweep above
  // already lapsed the ones that reached zero.
  return rows
    .map(({ targetStats, ...row }) => ({ ...row, amount: config ? warrantAmountNow(config, row, targetStats, now) : row.amount }))
    .filter((row) => row.amount > 0);
}

/**
 * Aggression override (v1 bountyAggression, #415): the wronged faction
 * shoots on sight while a warrant is live AND your cooled heat is above the
 * config threshold (`shootOnSightHeat`).
 */
export async function factionShootsOnSightAt(
  tx: Tx | Db,
  player: { id: string; galaxyId: string; stats: unknown },
  source: FactionBountySource,
  config: BountyConfig,
  now: Date
): Promise<boolean> {
  if (!factionShootsOnSight(config, (player.stats ?? {}) as Record<string, number>, source, now.getTime())) return false;
  return hasActiveBounty(tx, player.galaxyId, player.id, source);
}

/**
 * The encounter-time check (npc.ts): loads the galaxy's bounty config; with
 * none seeded it falls back to the pre-#415 rule (any live warrant).
 */
export async function wrongedFactionShootsOnSight(
  tx: Tx | Db,
  player: { id: string; galaxyId: string; stats: unknown },
  source: FactionBountySource,
  now: Date
): Promise<boolean> {
  const config = await bountyConfigOrNull(tx, player.galaxyId);
  if (!config) return hasActiveBounty(tx, player.galaxyId, player.id, source);
  return factionShootsOnSightAt(tx, player, source, config, now);
}

/**
 * npc.ts's entry point: loads the galaxy's bounty config itself. Without a
 * config it falls back to the pre-#415 rule (any live warrant).
 */
export async function shootsOnSight(
  tx: Tx | Db,
  player: { id: string; galaxyId: string; stats: unknown },
  source: FactionBountySource,
  now: Date
): Promise<boolean> {
  const config = await bountyConfigOrNull(tx, player.galaxyId);
  if (!config) return hasActiveBounty(tx, player.galaxyId, player.id, source);
  return factionShootsOnSightAt(tx, player, source, config, now);
}

/** Is a warrant row live (status active) for this source? */
export async function hasActiveBounty(tx: Tx | Db, galaxyId: string, playerId: string, source: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: bounties.id })
    .from(bounties)
    .where(
      and(eq(bounties.galaxyId, galaxyId), eq(bounties.targetPlayerId, playerId), eq(bounties.source, source), eq(bounties.status, "active"))
    )
    .limit(1);
  return !!row;
}
