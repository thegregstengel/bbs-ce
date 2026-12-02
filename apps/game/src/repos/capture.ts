/**
 * Port capture-and-hold repository — conflict spec §3. Attack wears the
 * garrison (lazy-seeded from stock value); zero garrison opens a capture
 * window until the next 4h tick; captures are corp-held with truce, hold
 * caps, tax skim (hooked in trade), and upkeep/delinquency turnover
 * (processPortUpkeep — the S1.5 job calls it per tick).
 */
import { and, eq, gte, isNotNull, isNull, sql as dsql } from "drizzle-orm";
import { corps, corpLedger, corpMembers, outboxEvents, players, portAttacks, ports, portStakes, portStock, ships, type Db } from "@bbs/db";
import {
  TURN_COSTS,
  abilityValueOf,
  boostCredits,
  applyDamageWithHullSpill,
  bannerAllowsPort,
  factionSideOf,
  toCorpAlignment,
  portFactionOf,
  applyAlignmentDeed,
  corpHoldCap,
  garrisonSeed,
  getCycleBoundary,
  portSiegeAlignmentDelta,
  normalizeTech,
  fortifyCap,
  fortifyQuote,
  DEFAULT_CYCLE_INTERVAL_HOURS,
  heldPortPnl,
  heldPortTaxSkim,
  heldPortTickNet,
  isPirateSideAct,
  stakesSurvive,
  razeLockedUntil,
  razeLoot,
  resolveSiege,
  upkeepDue,
  validateCaptureConfig,
  type CaptureConfig,
  type CorpAlignmentConfig,
  type HeldPortPnl,
  type ShipCatalog,
} from "@bbs/domain";
import type { PlayerRow } from "./players.js";
import { destroyShipAndEjectPod, noShipMessage } from "./destruction.js";
import { spendTurns } from "./turns.js";
import { getFactionConfig } from "./config.js";
import { autoLaunch, breakCloak } from "./items.js";
import { aggressorImmunityViolation } from "./pvpGates.js";
import { recordCreditFlow } from "@bbs/jobs";
import { wipePortStakes } from "./portStakes.js";

export class CaptureError extends Error {
  constructor(
    public readonly code:
      | "NOT_IN_GALAXY"
      | "NO_SUCH_PORT"
      | "PROTECTED"
      | "DESTROYED"
      | "TRUCE"
      | "COOLDOWN"
      | "NOT_CAPTURABLE"
      | "NO_CORP"
      | "HOLD_CAP"
      // Corp alignment spec §5.1 — a banner may not hold the opposing
      // faction's archetypes. Attacking and razing are never banner-gated.
      | "BANNER_CONFLICT"
      | "NOT_HOLDER"
      | "NO_ACTIVE_SHIP"
      // pvpGates.aggressorImmunityViolation — no sieging from behind a shield.
      | "IMMUNE"
      // Your own corp already holds it — sieging/re-capturing it would reset
      // truce + delinquency and farm standing/enemyPortCaptures.
      | "OWN_PORT"
      // #360: razed within the last razeLockDays — the rubble is still warm.
      | "RAZE_LOCKED"
      // #363: fortification is bought by the holding corp's own members.
      | "FORTIFY_FULL"
      | "INSUFFICIENT_CREDITS",
    message: string
  ) {
    super(message);
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type PortRow = typeof ports.$inferSelect;

async function lockPlayer(tx: Tx, playerId: string): Promise<PlayerRow> {
  const [row] = await tx.select().from(players).where(eq(players.id, playerId)).for("update");
  if (!row || row.leftAt) throw new CaptureError("NOT_IN_GALAXY", "Not in an active season");
  return row;
}

/**
 * The gates every HOSTILE port act (attack, capture, raze) shares: aggressor
 * immunity (pvpGates — a held port is another corp's asset, and even a
 * neutral siege opens a capture window you would contest from behind a
 * shield) and the own-corp guard (a holder sieging its own port re-seeds the
 * truce, wipes delinquency and farms enemy-capture standing).
 */
function assertHostilePortAct(player: PlayerRow, port: PortRow, now: Date): void {
  const immune = aggressorImmunityViolation(player, now);
  if (immune) throw new CaptureError("IMMUNE", immune.message);
  if (port.ownerCorpId && player.corpId && port.ownerCorpId === player.corpId) {
    throw new CaptureError("OWN_PORT", "Your corporation already holds this port");
  }
}

async function lockPort(tx: Tx, player: PlayerRow, portId: string, config: CaptureConfig): Promise<PortRow> {
  const [port] = await tx
    .select()
    .from(ports)
    .where(and(eq(ports.id, portId), eq(ports.galaxyId, player.galaxyId)))
    .for("update");
  if (!port) throw new CaptureError("NO_SUCH_PORT", "No such port");
  if (port.sectorNumber !== player.sectorNumber) throw new CaptureError("NO_SUCH_PORT", "You must be at the port");
  if (config.protectedArchetypes.includes(port.archetype)) {
    throw new CaptureError("PROTECTED", "That port is under absolute protection");
  }
  if (port.destroyed) throw new CaptureError("DESTROYED", "That port is already rubble");
  return port;
}

/** Σ stock × anchorBuy — the port's siege/upkeep valuation. */
export async function stockValueOf(tx: Tx | Db, portId: string): Promise<number> {
  const [row] = await tx
    .select({ v: dsql<number>`coalesce(sum(${portStock.stock} * ${portStock.anchorBuy}), 0)::bigint` })
    .from(portStock)
    .where(eq(portStock.portId, portId));
  return Number(row?.v ?? 0);
}

export async function attackPort(
  db: Db,
  input: { playerId: string; portId: string; config: CaptureConfig; shipCatalog: ShipCatalog; rng: () => number; now?: Date }
): Promise<{
  player: PlayerRow;
  won: boolean;
  winProbability: number;
  garrison: number;
  capturable: boolean;
  skim: number;
  hullDamage: number;
  shipDestroyed: boolean;
}> {
  const now = input.now ?? new Date();
  const { config } = input;
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const port = await lockPort(tx, player, input.portId, config);
    assertHostilePortAct(player, port, now);

    if (port.ownerCorpId && port.capturedAt && now.getTime() - port.capturedAt.getTime() < config.truceHours * 3600_000) {
      throw new CaptureError("TRUCE", "This port is under a post-capture truce");
    }
    const [cooldown] = await tx
      .select()
      .from(portAttacks)
      .where(and(eq(portAttacks.portId, port.id), eq(portAttacks.playerId, player.id)))
      .limit(1);
    if (cooldown && now.getTime() - cooldown.lastAttackAt.getTime() < config.attackCooldownMs) {
      throw new CaptureError("COOLDOWN", "You attacked this port too recently");
    }

    const [ship] = await tx
      .select()
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .for("update");
    if (!ship) throw new CaptureError("NO_ACTIVE_SHIP", noShipMessage(player));

    const stockValue = await stockValueOf(tx, port.id);
    let garrison = port.garrison;
    let garrisonShields = port.garrisonShields;
    if (!port.garrisonSeeded) {
      garrison = garrisonSeed(config, stockValue);
      garrisonShields = Math.floor(garrison * 0.5);
    }

    const turnFields = await spendTurns(tx, player, config.attackTurnCost, now);
    await breakCloak(tx, player.id); // a siege is hostile action — drops the cloak (v1 #815)
    await autoLaunch(tx, player.id); // ...and the landing shield (#407)
    const shipClass = input.shipCatalog.classes.find((c) => c.key === ship.classKey);
    const siege = resolveSiege(
      config,
      // combat_ai (tech hub) boosts siege fighters too — spec §3's combatAiBoost was
      // waiting on the module's restore; wired from the flag at read time.
      // Signature abilities: enforcer siege_bonus (power), raider raid_loot_bonus (skim).
      {
        fighters: ship.fighters,
        shields: ship.shields,
        torps: ship.torps,
        hull: ship.hull,
        hasCombatAi: !!normalizeTech(ship.upgrades).modules["combat_ai"],
        siegeBonus: abilityValueOf(shipClass, "siege_bonus"),
        lootBonus: abilityValueOf(shipClass, "raid_loot_bonus"),
      },
      { garrison, shieldBonus: garrisonShields > 0 ? 0.5 : 0, structuralDefense: 0 },
      stockValue,
      input.rng
    );

    const capturable = siege.garrisonAfter === 0;
    await tx
      .update(ports)
      .set({
        garrison: siege.garrisonAfter,
        garrisonShields: Math.floor(garrisonShields * (siege.won ? 0.5 : 0.8)),
        garrisonSeeded: true,
        ...(capturable ? { capturableUntil: getCycleBoundary(now).nextBoundary } : {}),
      })
      .where(eq(ports.id, port.id));
    await tx
      .insert(portAttacks)
      .values({ portId: port.id, playerId: player.id, lastAttackAt: now })
      .onConflictDoUpdate({ target: [portAttacks.portId, portAttacks.playerId], set: { lastAttackAt: now } });

    // Hull spec §3.3: siege losses run the spill primitive both ways — a win
    // costs v1-parity shield damage; a defeat is a heavy loss with hull spill
    // (NO disable). Hull 0 destroys — sieging on depleted shields is suicidal.
    const spill = applyDamageWithHullSpill({ shields: ship.shields, hull: ship.hull }, siege.attackerLosses.damage);
    let shipDestroyed = false;
    if (spill.destroyed) {
      shipDestroyed = true;
      await destroyShipAndEjectPod(tx, { player, shipId: ship.id, cause: "siege" });
    } else {
      await tx
        .update(ships)
        .set({
          fighters: Math.max(0, ship.fighters - siege.attackerLosses.fighters),
          shields: spill.shields,
          hull: spill.hull,
        })
        .where(eq(ships.id, ship.id));
    }

    // v1 faction consequences: raiding underworld ports pleases the
    // Federation-averse; hitting a FEDERATION port costs the most (factions
    // spec). One copy of the table lives in the domain.
    const alignmentDelta = portSiegeAlignmentDelta(config, port.archetype);
    const [updated] = await tx
      .update(players)
      .set({
        ...turnFields,
        ...(shipDestroyed ? { turns: 0 } : {}),
        credits: player.credits + siege.skim,
        alignment: applyAlignmentDeed(player.alignment, alignmentDelta),
        standing: await (async () => {
          // Factions spec §3: hitting a faction's port bleeds standing with it.
          const faction = portFactionOf(port.archetype);
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "siege_loot", amount: siege.skim, now });
          if (faction === "neutral") return player.standing;
          const factions = await getFactionConfig(tx as never, player.galaxyId);
          const next = { ...((player.standing ?? {}) as Record<string, number>) };
          next[faction] = Math.max(0, (next[faction] ?? 0) - factions.standingLosses.portAttack);
          return next;
        })(),
      })
      .where(eq(players.id, player.id))
      .returning();

    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "PortAttacked",
      payload: { portId: port.id, won: siege.won, garrison: siege.garrisonAfter, capturable },
    });
    return {
      player: updated!,
      won: siege.won,
      winProbability: siege.winProbability,
      garrison: siege.garrisonAfter,
      capturable,
      skim: siege.skim,
      hullDamage: spill.hullLoss,
      shipDestroyed,
    };
  });
}

export async function capturePort(
  db: Db,
  input: {
    playerId: string;
    portId: string;
    config: CaptureConfig;
    /** Corp alignment spec §5.1/§5.2 — omit and both gates are inert. */
    corpAlignment?: CorpAlignmentConfig;
    turnCost?: number;
    now?: Date;
  }
): Promise<{ player: PlayerRow; corpId: string }> {
  const now = input.now ?? new Date();
  const { config } = input;
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const port = await lockPort(tx, player, input.portId, config);
    if (!player.corpId) throw new CaptureError("NO_CORP", "Holding a port requires a corporation");
    assertHostilePortAct(player, port, now);
    if (port.garrison > 0 || !port.capturableUntil || port.capturableUntil <= now) {
      throw new CaptureError("NOT_CAPTURABLE", "The port's defenses stand");
    }
    const [corpRow] = await tx.select().from(corps).where(eq(corps.id, player.corpId)).for("update");
    const banner = toCorpAlignment(corpRow?.alignment);
    // §5.1: the banner gates HOLDING, never attacking. Written against the
    // archetype→faction map, so it stays correct the day a season
    // un-protects a faction starport.
    if (input.corpAlignment?.enabled && input.corpAlignment.territoryEnforced && !bannerAllowsPort(banner, port.archetype)) {
      throw new CaptureError(
        "BANNER_CONFLICT",
        `A ${banner} corporation cannot hold a ${port.archetype} port — strike the banner or leave this one neutral`
      );
    }
    const [held] = await tx
      .select({ n: dsql<number>`count(*)::int` })
      .from(ports)
      .where(and(eq(ports.ownerCorpId, player.corpId), eq(ports.destroyed, false)));
    const [memberCount] = await tx
      .select({ n: dsql<number>`count(*)::int` })
      .from(corpMembers)
      .where(eq(corpMembers.corpId, player.corpId));
    // §5.2: a committed banner buys exactly one extra slot — THE only
    // numeric perk corp alignment confers anywhere in the game.
    const cap = corpHoldCap(
      config,
      memberCount?.n ?? 0,
      input.corpAlignment ? { alignment: banner, config: input.corpAlignment } : undefined
    );
    if ((held?.n ?? 0) >= cap) {
      throw new CaptureError("HOLD_CAP", "Your corporation holds all the ports it can sustain");
    }

    const turnFields = await spendTurns(tx, player, input.turnCost ?? TURN_COSTS.captureFollowup, now);
    await breakCloak(tx, player.id);
    await autoLaunch(tx, player.id);
    await tx
      .update(ports)
      .set({
        ownerCorpId: player.corpId,
        capturedAt: now,
        capturableUntil: null,
        delinquentTicks: 0,
        // Row-level provenance (audit): the corp holds the port, but a PERSON
        // took it — record them. The handle rides alongside the id because
        // handles are mutable (renameCaptain) and reusable (the unique index
        // is partial on leftAt), so neither one substitutes for the other.
        // owner_corp_name is snapshotted because owner_corp_id has no FK by
        // design — corps are hard-deleted on dissolve and the id dangles.
        capturedByPlayerId: player.id,
        capturedByHandle: player.handle,
        ownerCorpName: corpRow?.name ?? null,
      })
      .where(eq(ports.id, port.id));
    // Faction war attribution (spec §6): capturing the ENEMY's port counts ×10
    // — and pays own-faction standing (spec §3: port captures in enemy space).
    const stats = { ...(player.stats as Record<string, number>) };
    const standing = { ...((player.standing ?? {}) as Record<string, number>) };
    const factions = await getFactionConfig(tx as never, player.galaxyId);
    const portSide = portFactionOf(port.archetype);
    const mySide = factionSideOf(player.alignment, factions);
    if (portSide !== "neutral" && mySide !== "neutral" && portSide !== mySide) {
      stats.enemyPortCaptures = (stats.enemyPortCaptures ?? 0) + 1;
      standing[mySide] = (standing[mySide] ?? 0) + factions.standingRewards.enemyPortCapture;
    }
    const [updated] = await tx
      .update(players)
      .set({ ...turnFields, stats, standing })
      .where(eq(players.id, player.id))
      .returning();
    // Feed story enrichment: names, not ids — describeEvent renders these
    // (corpRow is the row already locked above for the §5.1 banner check).
    // PUBLIC galaxy story (feed.ts): playerId null = everyone's feed. The
    // holding corp's id is `holderCorpId` deliberately — a `corpId` payload
    // field trips live.ts's corp-lane restriction and would confine this
    // public story to the corp's own members.
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: null,
      eventType: "PortCaptured",
      payload: {
        portId: port.id,
        holderCorpId: player.corpId,
        portName: port.name,
        sectorNumber: port.sectorNumber,
        corpName: corpRow?.name ?? null,
        capturedByHandle: player.handle,
        capturedByPlayerId: player.id,
      },
    });
    // A pirate-side capture (a pirate-bannered corp or a captor in the pirate
    // band) wipes every lawful stake on the port with no refund. A lawful or
    // neutral capture keeps them.
    if (!stakesSurvive({ kind: "capture", pirateSide: isPirateSideAct(mySide, banner) })) {
      await wipePortStakes(tx, {
        galaxyId: player.galaxyId,
        port,
        reason: "captured",
        byHandle: player.handle,
        corpName: corpRow?.name ?? null,
      });
    }
    return { player: updated!, corpId: player.corpId };
  });
}

/** Raze a defenseless port instead of holding it (spec §3.4; no corp needed). */
export async function razePort(
  db: Db,
  input: { playerId: string; portId: string; config: CaptureConfig; shipCatalog: ShipCatalog; turnCost?: number; now?: Date }
): Promise<{ player: PlayerRow; loot: number }> {
  const now = input.now ?? new Date();
  const { config } = input;
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const port = await lockPort(tx, player, input.portId, config);
    assertHostilePortAct(player, port, now);
    if (port.garrison > 0 || !port.capturableUntil || port.capturableUntil <= now) {
      throw new CaptureError("NOT_CAPTURABLE", "The port's defenses stand");
    }
    // #360: razing was farmable every 4h (respawn at the next boundary). The
    // mark survives the respawn — the port can still be sieged and captured.
    const lockedUntil = razeLockedUntil(config, port.lastRazedAt);
    if (lockedUntil && lockedUntil > now) {
      throw new CaptureError(
        "RAZE_LOCKED",
        `This port was razed recently and can't be razed again until ${lockedUntil.toISOString().slice(0, 10)} — capture it instead`
      );
    }
    const stockValue = await stockValueOf(tx, port.id);
    // Raider-line raid_loot_bonus signature ability fattens the raze haul.
    const [ship] = await tx
      .select({ classKey: ships.classKey })
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .limit(1);
    const shipClass = input.shipCatalog.classes.find((c) => c.key === ship?.classKey);
    // Credit Booster: raze loot is game-paid (the port's stock value), so it boosts.
    const loot = boostCredits(razeLoot(config, stockValue, abilityValueOf(shipClass, "raid_loot_bonus")), player.boosters, now);
    const turnFields = await spendTurns(tx, player, input.turnCost ?? TURN_COSTS.captureFollowup, now);
    await breakCloak(tx, player.id);
    await autoLaunch(tx, player.id);
    await tx
      .update(ports)
      .set({
        destroyed: true,
        ownerCorpId: null,
        capturedAt: null,
        // The hold is over — the provenance columns describe a CURRENT hold.
        capturedByPlayerId: null,
        capturedByHandle: null,
        ownerCorpName: null,
        capturableUntil: null,
        respawnAt: getCycleBoundary(now).nextBoundary,
        lastRazedAt: now,
      })
      .where(eq(ports.id, port.id));
    const [updated] = await tx
      .update(players)
      .set({ ...turnFields, credits: player.credits + loot })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "raze_loot", amount: loot, now });
    // PUBLIC galaxy story (playerId null, no corpId) — the same lane
    // `PortCaptured` uses, and for a stronger reason: a capture changes who
    // collects the tax, a raze removes a fixture every captain in the galaxy
    // trades at until it respawns. This used to be a PRIVATE row on the
    // razer's own lane, so the one map-altering act in the game happened with
    // no witness and nobody named. The credit haul deliberately does NOT ride
    // the public payload (the `BountyClaimsPaidOut` rule: exact wealth stays
    // off the public wire) — the razer gets `loot` back from this call.
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: null,
      eventType: "PortDestroyed",
      payload: {
        portId: port.id,
        portName: port.name,
        sectorNumber: port.sectorNumber,
        playerId: player.id,
        handle: player.handle,
      },
    });
    // #364: a raze always wipes the port's stakes (no refund) — whoever razes it.
    if (!stakesSurvive({ kind: "raze" })) {
      await wipePortStakes(tx, { galaxyId: player.galaxyId, port, reason: "razed", byHandle: player.handle });
    }
    return { player: updated!, loot };
  });
}

/** Owner corp lets a port go voluntarily (officer+ checked by the router via corps). */
export async function releasePort(db: Db, input: { playerId: string; portId: string; config: CaptureConfig }): Promise<void> {
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const port = await lockPort(tx, player, input.portId, input.config);
    if (!port.ownerCorpId || port.ownerCorpId !== player.corpId) {
      throw new CaptureError("NOT_HOLDER", "Your corporation does not hold this port");
    }
    const [membership] = await tx
      .select()
      .from(corpMembers)
      .where(and(eq(corpMembers.corpId, player.corpId!), eq(corpMembers.playerId, player.id)))
      .limit(1);
    if (!membership || membership.role === "member") {
      throw new CaptureError("NOT_HOLDER", "Officers and leaders release ports");
    }
    await tx
      .update(ports)
      // Provenance clears with the hold (the capture stays on record in the
      // outbox event and game_log).
      .set({ ownerCorpId: null, capturedAt: null, delinquentTicks: 0, capturedByPlayerId: null, capturedByHandle: null, ownerCorpName: null })
      .where(eq(ports.id, port.id));
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "PortReleased",
      payload: { portId: port.id },
    });
  });
}

/**
 * #363 fortification — a member of the holding corp, docked at the port,
 * buys garrison fighters from their own wallet (credit sink `port_fortify`).
 * The garrison tops out at seed × fortifyCapMultiple; the 4h regrowth never
 * strips fighters above the seed, so what you buy stays until a siege takes
 * it. Partial fills are clamped to the room left, never rejected.
 */
export async function fortifyPort(
  db: Db,
  input: { playerId: string; portId: string; fighters: number; config: CaptureConfig; now?: Date }
): Promise<{ player: PlayerRow; bought: number; cost: number; garrison: number; cap: number }> {
  const now = input.now ?? new Date();
  const { config } = input;
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const port = await lockPort(tx, player, input.portId, config);
    if (!port.ownerCorpId || !player.corpId || port.ownerCorpId !== player.corpId) {
      throw new CaptureError("NOT_HOLDER", "Only the holding corporation can fortify this port");
    }
    const stockValue = await stockValueOf(tx, port.id);
    const seed = garrisonSeed(config, stockValue);
    const quote = fortifyQuote(config, { garrison: port.garrison, seed, requested: input.fighters });
    if (quote.fighters <= 0) {
      throw new CaptureError("FORTIFY_FULL", `The garrison is already at its ${quote.cap.toLocaleString()}-fighter limit`);
    }
    if (player.credits < quote.cost) {
      throw new CaptureError(
        "INSUFFICIENT_CREDITS",
        `${quote.fighters.toLocaleString()} fighters cost ${quote.cost.toLocaleString()} credits`
      );
    }
    const garrison = port.garrison + quote.fighters;
    await tx.update(ports).set({ garrison, garrisonSeeded: true }).where(eq(ports.id, port.id));
    const [updated] = await tx
      .update(players)
      .set({ credits: player.credits - quote.cost })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "port_fortify", amount: quote.cost, now });
    // Wallet-paid, so the treasury doesn't move (amount null) — but the corp
    // sees who is investing in which port.
    await tx.insert(corpLedger).values({
      corpId: player.corpId,
      galaxyId: player.galaxyId,
      action: "port_fortified",
      actorPlayerId: player.id,
      actorHandle: player.handle,
      amount: null,
      detail: { portId: port.id, portName: port.name, fighters: quote.fighters, cost: quote.cost, garrisonAfter: garrison },
    });
    return { player: updated!, bought: quote.fighters, cost: quote.cost, garrison, cap: quote.cap };
  });
}

export interface PortControlStatus {
  portId: string;
  name: string;
  archetype: string;
  /** Protected starports can never be attacked, held or razed. */
  protected: boolean;
  heldBy: { corpId: string; corpName: string | null } | null;
  heldByMyCorp: boolean;
  /** Current garrison — an unseeded neutral port shows the seed it will muster on first contact. */
  garrison: number;
  garrisonShields: number;
  seed: number;
  fortifyCap: number;
  fortifyCostPerFighter: number;
  capturableUntil: string | null;
  truceUntil: string | null;
  razeLockedUntil: string | null;
  attackCooldownUntil: string | null;
  /** Per-4h-tick books if (or while) held: levy in, upkeep out — tax income comes on top. */
  books: { levy: number; upkeep: number; net: number };
  /** The viewer's corp hold count vs cap; null without a corp. */
  holdings: { held: number; cap: number } | null;
  /**
   * #362: the holder's P&L per day — levy, upkeep, tax skim (the holding
   * corp's own takings over the last 24h, holder eyes only), net, and the
   * trades/day that break even. Everyone else sees the levy/upkeep side only.
   */
  pnl: HeldPortPnl;
}

/**
 * #364 → #362: the port's active stakeholders' levy shares, in the upkeep
 * tick's payout order (same filter: departed captains' stakes sit idle).
 */
async function activeStakeShares(db: Db, portId: string): Promise<number[]> {
  const rows = await db
    .select({ shareBp: portStakes.shareBp })
    .from(portStakes)
    .innerJoin(players, eq(players.id, portStakes.playerId))
    .where(and(eq(portStakes.portId, portId), isNull(players.leftAt)))
    .orderBy(portStakes.createdAt, portStakes.id);
  return rows.map((r) => r.shareBp / 10_000);
}

/** #362: how far back the holder P&L measures tax skim. */
export const PORT_PNL_WINDOW_HOURS = 24;

/**
 * #362: the tax skim this port's trades paid its CURRENT holder over the
 * window — every TradeExecuted at the port since max(capture, now − 24h),
 * each skimmed by heldPortTaxSkim (the trade tx's own function).
 */
async function observedTaxSkim(
  db: Db,
  port: { id: string; galaxyId: string; capturedAt: Date | null },
  config: CaptureConfig,
  now: Date
): Promise<{ taxSkim: number; trades: number; windowHours: number }> {
  const windowStart = new Date(now.getTime() - PORT_PNL_WINDOW_HOURS * 3_600_000);
  const since = port.capturedAt && port.capturedAt > windowStart ? port.capturedAt : windowStart;
  const rows = await db
    .select({ tax: dsql<string | null>`${outboxEvents.payload}->>'tax'` })
    .from(outboxEvents)
    .where(
      and(
        eq(outboxEvents.galaxyId, port.galaxyId),
        eq(outboxEvents.eventType, "TradeExecuted"),
        gte(outboxEvents.createdAt, since),
        dsql`${outboxEvents.payload}->>'portId' = ${port.id}`
      )
    );
  const taxSkim = rows.reduce((sum, r) => sum + heldPortTaxSkim(config, Number(r.tax ?? 0)), 0);
  return { taxSkim, trades: rows.length, windowHours: Math.round(((now.getTime() - since.getTime()) / 3_600_000) * 10) / 10 };
}

/** #358–#363: everything the port-control card needs, for the port you're docked at. */
export async function portControlStatus(
  db: Db,
  input: {
    playerId: string;
    portId: string;
    config: CaptureConfig;
    corpAlignment?: CorpAlignmentConfig;
    now?: Date;
  }
): Promise<PortControlStatus> {
  const now = input.now ?? new Date();
  const { config } = input;
  const [player] = await db.select().from(players).where(eq(players.id, input.playerId)).limit(1);
  if (!player || player.leftAt) throw new CaptureError("NOT_IN_GALAXY", "Not in an active season");
  const [port] = await db
    .select()
    .from(ports)
    .where(and(eq(ports.id, input.portId), eq(ports.galaxyId, player.galaxyId)))
    .limit(1);
  if (!port || port.destroyed) throw new CaptureError("NO_SUCH_PORT", "No such port");
  if (port.sectorNumber !== player.sectorNumber) throw new CaptureError("NO_SUCH_PORT", "You must be at the port");
  const stockValue = await stockValueOf(db, port.id);
  const seed = garrisonSeed(config, stockValue);
  const garrison = port.garrisonSeeded ? port.garrison : seed;
  const garrisonShields = port.garrisonSeeded ? port.garrisonShields : Math.floor(seed * 0.5);
  const truceEnds =
    port.ownerCorpId && port.capturedAt ? new Date(port.capturedAt.getTime() + config.truceHours * 3600_000) : null;
  const lockEnds = razeLockedUntil(config, port.lastRazedAt);
  const [cooldown] = await db
    .select()
    .from(portAttacks)
    .where(and(eq(portAttacks.portId, port.id), eq(portAttacks.playerId, player.id)))
    .limit(1);
  const cooldownEnds = cooldown ? new Date(cooldown.lastAttackAt.getTime() + config.attackCooldownMs) : null;
  const heldByMyCorp = !!port.ownerCorpId && port.ownerCorpId === player.corpId;
  let holdings: PortControlStatus["holdings"] = null;
  if (player.corpId) {
    const [held] = await db
      .select({ n: dsql<number>`count(*)::int` })
      .from(ports)
      .where(and(eq(ports.ownerCorpId, player.corpId), eq(ports.destroyed, false)));
    const [members] = await db
      .select({ n: dsql<number>`count(*)::int` })
      .from(corpMembers)
      .where(eq(corpMembers.corpId, player.corpId));
    const [corpRow] = await db.select({ alignment: corps.alignment }).from(corps).where(eq(corps.id, player.corpId)).limit(1);
    const cap = corpHoldCap(
      config,
      members?.n ?? 0,
      input.corpAlignment ? { alignment: toCorpAlignment(corpRow?.alignment), config: input.corpAlignment } : undefined
    );
    holdings = { held: held?.n ?? 0, cap };
  }
  return {
    portId: port.id,
    name: port.name,
    archetype: port.archetype,
    protected: config.protectedArchetypes.includes(port.archetype),
    heldBy: port.ownerCorpId ? { corpId: port.ownerCorpId, corpName: port.ownerCorpName } : null,
    heldByMyCorp,
    garrison,
    garrisonShields,
    seed,
    fortifyCap: fortifyCap(config, seed),
    fortifyCostPerFighter: config.fortifyCostPerFighter,
    capturableUntil: port.capturableUntil && port.capturableUntil > now ? port.capturableUntil.toISOString() : null,
    truceUntil: truceEnds && truceEnds > now ? truceEnds.toISOString() : null,
    razeLockedUntil: lockEnds && lockEnds > now ? lockEnds.toISOString() : null,
    attackCooldownUntil: cooldownEnds && cooldownEnds > now ? cooldownEnds.toISOString() : null,
    books: heldPortTickNet(config, stockValue),
    holdings,
    pnl: heldPortPnl(config, {
      stockValue,
      ticksPerDay: 24 / DEFAULT_CYCLE_INTERVAL_HOURS,
      stakeShares: await activeStakeShares(db, port.id),
      ...(heldByMyCorp ? { observed: await observedTaxSkim(db, port, config, now) } : {}),
    }),
  };
}

// processPortUpkeep moved to @bbs/jobs (the worker owns ticks); re-exported for tests.
export { processPortUpkeep } from "@bbs/jobs";
