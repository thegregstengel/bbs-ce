/**
 * Fleet combat — conflict spec §2 (v1 fleetInitiateV1). Up to FLEET_CAP
 * same-corp, co-located ships strike as ONE synthetic attacker wearing the
 * leader's hull profile; one resolver roll; attrition redistributes by
 * real-stat share. Credit loot goes to the CORP BANK (zero-sum from the
 * target); cargo loot forfeits until corp Starbases arrive with planets
 * (v1: forfeited without a built Starbase). A defender win loots the
 * LEADER's personal wallet.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { combatLogs, corps, fleetMembers, fleets, outboxEvents, planets, players, shipCargo, ships, type Db } from "@bbs/db";
import {
  TURN_COSTS,
  applyDamageWithHullSpill,
  buildPlayerParticipant,
  isPvpImmune,
  resolveCombat,
  seededRng,
  type ShipCatalog,
} from "@bbs/domain";
import type { PlayerRow } from "./players.js";
import { destroyShipAndEjectPod, withDeath } from "./destruction.js";
import { spendTurns } from "./turns.js";
import { autoLaunch, breakCloak } from "./items.js";
import { checkPvpGates, loadCombatSector } from "./pvpGates.js";
import { collectBountiesOnWin } from "./bounty.js";
import { writeCorpLedger } from "./corpLedger.js";
import type { BountyConfig } from "@bbs/domain";
import { fighterCombatBonus, pvpCreditCapFor } from "@bbs/domain";
import { getHullEconomyConfig, getProgressionConfig, getRolesConfig, getXpMultiplier } from "./config.js";
import { settleCombatOutcome } from "./pvpSettlement.js";
import { applyXpGain, recordXpDaily } from "../util/xp.js";

export const FLEET_CAP = 3; // conflict spec §2: stays 3 pending live data

export class FleetError extends Error {
  constructor(
    public readonly code:
      | "NOT_IN_GALAXY"
      | "NO_CORP"
      | "ALREADY_IN_FLEET"
      | "NO_FLEET"
      | "FLEET_FULL"
      | "NOT_LEADER"
      | "WRONG_CORP"
      | "NOT_ASSEMBLED"
      | "IMMUNE"
      | "PVP_GATES",
    message: string
  ) {
    super(message);
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

async function lockPlayer(tx: Tx, playerId: string): Promise<PlayerRow> {
  const [row] = await tx.select().from(players).where(eq(players.id, playerId)).for("update");
  if (!row || row.leftAt) throw new FleetError("NOT_IN_GALAXY", "Not in an active season");
  return row;
}

export async function formFleet(db: Db, input: { playerId: string }): Promise<{ fleetId: string }> {
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    if (!player.corpId) throw new FleetError("NO_CORP", "Fleets are corp formations");
    const [existing] = await tx.select().from(fleetMembers).where(eq(fleetMembers.playerId, player.id)).limit(1);
    if (existing) throw new FleetError("ALREADY_IN_FLEET", "You are already in a fleet");
    const [fleet] = await tx
      .insert(fleets)
      .values({ galaxyId: player.galaxyId, corpId: player.corpId, leaderPlayerId: player.id })
      .returning();
    await tx.insert(fleetMembers).values({ fleetId: fleet!.id, playerId: player.id });
    return { fleetId: fleet!.id };
  });
}

export async function joinFleet(db: Db, input: { playerId: string; fleetId: string }): Promise<void> {
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const [fleet] = await tx.select().from(fleets).where(eq(fleets.id, input.fleetId)).for("update");
    if (!fleet || fleet.galaxyId !== player.galaxyId) throw new FleetError("NO_FLEET", "No such fleet");
    if (!player.corpId || player.corpId !== fleet.corpId) throw new FleetError("WRONG_CORP", "Fleets are corp-only");
    const [existing] = await tx.select().from(fleetMembers).where(eq(fleetMembers.playerId, player.id)).limit(1);
    if (existing) throw new FleetError("ALREADY_IN_FLEET", "You are already in a fleet");
    const members = await tx.select().from(fleetMembers).where(eq(fleetMembers.fleetId, fleet.id));
    if (members.length >= FLEET_CAP) throw new FleetError("FLEET_FULL", `Fleets cap at ${FLEET_CAP} ships`);
    await tx.insert(fleetMembers).values({ fleetId: fleet.id, playerId: player.id });
  });
}

export async function leaveFleet(db: Db, input: { playerId: string }): Promise<{ disbanded: boolean }> {
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const [membership] = await tx.select().from(fleetMembers).where(eq(fleetMembers.playerId, player.id)).limit(1);
    if (!membership) throw new FleetError("NO_FLEET", "You are not in a fleet");
    const [fleet] = await tx.select().from(fleets).where(eq(fleets.id, membership.fleetId)).for("update");
    if (fleet && fleet.leaderPlayerId === player.id) {
      await tx.delete(fleets).where(eq(fleets.id, fleet.id)); // members cascade
      return { disbanded: true };
    }
    await tx.delete(fleetMembers).where(and(eq(fleetMembers.fleetId, membership.fleetId), eq(fleetMembers.playerId, player.id)));
    return { disbanded: false };
  });
}

/**
 * Drop a player out of any fleet — called wherever corp membership ends
 * (leave, kick, dissolve). Fleets are corp formations, so fleet membership
 * that outlives corp membership is a hole: it left corpless fleet leaders
 * able to strike through `fleet.strike` with the friendly-fire check
 * short-circuited. Leader leaving disbands the fleet (members cascade),
 * exactly as `leaveFleet` does.
 */
export async function detachFromFleets(tx: Tx, playerId: string): Promise<void> {
  const [membership] = await tx.select().from(fleetMembers).where(eq(fleetMembers.playerId, playerId)).limit(1);
  if (!membership) return;
  const [fleet] = await tx.select().from(fleets).where(eq(fleets.id, membership.fleetId)).limit(1);
  if (fleet && fleet.leaderPlayerId === playerId) {
    await tx.delete(fleets).where(eq(fleets.id, fleet.id)); // members cascade
    return;
  }
  await tx.delete(fleetMembers).where(and(eq(fleetMembers.fleetId, membership.fleetId), eq(fleetMembers.playerId, playerId)));
}

export async function getMyFleet(db: Db, playerId: string) {
  const [membership] = await db.select().from(fleetMembers).where(eq(fleetMembers.playerId, playerId)).limit(1);
  if (!membership) return null;
  const [fleet] = await db.select().from(fleets).where(eq(fleets.id, membership.fleetId)).limit(1);
  if (!fleet) return null;
  const members = await db
    .select({ playerId: fleetMembers.playerId, handle: players.handle, sectorNumber: players.sectorNumber })
    .from(fleetMembers)
    .innerJoin(players, eq(players.id, fleetMembers.playerId))
    .where(eq(fleetMembers.fleetId, fleet.id));
  return { fleet, members };
}

/**
 * Corp fleets the player could join (v2.0.6 — the Battle Station's join list
 * had no pg discovery path): own-corp fleets with room, excluding any fleet
 * the player is already in. Leader handle + sector let the client show who's
 * assembling where (strike-time assembly still requires co-location).
 */
export async function listJoinableFleets(
  db: Db,
  playerId: string
): Promise<{ fleetId: string; leaderHandle: string; leaderSectorNumber: number; memberCount: number }[]> {
  const [player] = await db.select().from(players).where(eq(players.id, playerId));
  if (!player || player.leftAt || !player.corpId) return [];
  const corpFleets = await db
    .select()
    .from(fleets)
    .where(and(eq(fleets.galaxyId, player.galaxyId), eq(fleets.corpId, player.corpId)));
  if (corpFleets.length === 0) return [];
  const memberships = await db
    .select()
    .from(fleetMembers)
    .where(inArray(fleetMembers.fleetId, corpFleets.map((f) => f.id)));
  const leaders = await db
    .select({ id: players.id, handle: players.handle, sectorNumber: players.sectorNumber })
    .from(players)
    .where(inArray(players.id, corpFleets.map((f) => f.leaderPlayerId)));
  const inMine = new Set(memberships.filter((m) => m.playerId === playerId).map((m) => m.fleetId));
  return corpFleets
    .filter((f) => !inMine.has(f.id))
    .map((f) => {
      const leader = leaders.find((l) => l.id === f.leaderPlayerId);
      return {
        fleetId: f.id,
        leaderHandle: leader?.handle ?? "corpmate",
        leaderSectorNumber: leader?.sectorNumber ?? 0,
        memberCount: memberships.filter((m) => m.fleetId === f.id).length,
      };
    })
    .filter((f) => f.memberCount < FLEET_CAP);
}

export interface FleetStrikeOutcome {
  winner: "attacker" | "defender" | "escape";
  seed: number;
  lootToCorp: number;
  leaderLoss: number;
  memberAttrition: Array<{ playerId: string; fighters: number; shields: number; torps: number; hull: number; destroyed: boolean }>;
  defender: { handle: string; hullDamage: number; destroyed: boolean };
}

export async function fleetStrike(
  db: Db,
  input: {
    leaderPlayerId: string;
    targetPlayerId: string;
    shipCatalog: ShipCatalog;
    bounty?: BountyConfig;
    turnCost?: number;
    seed?: number;
    now?: Date;
  }
): Promise<FleetStrikeOutcome> {
  const now = input.now ?? new Date();
  const seed = input.seed ?? Math.floor(Math.random() * 2 ** 31);
  return db.transaction(async (tx) => {
    // Assemble the fleet, then lock every involved player row in id order.
    const [membership] = await tx.select().from(fleetMembers).where(eq(fleetMembers.playerId, input.leaderPlayerId)).limit(1);
    if (!membership) throw new FleetError("NO_FLEET", "You are not in a fleet");
    const [fleet] = await tx.select().from(fleets).where(eq(fleets.id, membership.fleetId)).for("update");
    if (!fleet || fleet.leaderPlayerId !== input.leaderPlayerId) throw new FleetError("NOT_LEADER", "Only the fleet leader strikes");
    const memberRows = await tx.select().from(fleetMembers).where(eq(fleetMembers.fleetId, fleet.id));

    const lockIds = [...memberRows.map((m) => m.playerId), input.targetPlayerId].sort();
    const locked = new Map<string, PlayerRow>();
    for (const id of lockIds) locked.set(id, await lockPlayer(tx, id));
    const leader = locked.get(input.leaderPlayerId)!;
    const target = locked.get(input.targetPlayerId)!;
    // Corp membership is re-checked at STRIKE time, not just at form/join:
    // leaving the corp used to leave the fleet standing, and a corpless leader
    // slipped past the friendly-fire check (`target.corpId && …` is vacuously
    // false when both sides are null).
    if (!leader.corpId || leader.corpId !== fleet.corpId) {
      throw new FleetError("WRONG_CORP", "Fleets are corp formations — you are no longer in this fleet's corporation");
    }

    // PvP gates (spec §2) — THE shared set (pvpGates.ts): self-target, safe
    // territory, the pvpEnabled kill switch, colocation, cloak, corp-mate and
    // landing protection. Immunity stays inline (see combat.initiate).
    const sector = await loadCombatSector(tx, leader.galaxyId, leader.sectorNumber);

    // Assembled members: co-located, battle-ready. Leader must be assembled.
    const assembled: Array<{ player: PlayerRow; ship: typeof ships.$inferSelect }> = [];
    for (const m of memberRows) {
      const p = locked.get(m.playerId)!;
      if (p.sectorNumber !== leader.sectorNumber) continue;
      const [ship] = await tx
        .select()
        .from(ships)
        .where(and(eq(ships.playerId, p.id), eq(ships.active, true)))
        .for("update");
      if (!ship) continue;
      assembled.push({ player: p, ship });
    }
    if (!assembled.some((a) => a.player.id === leader.id)) throw new FleetError("NOT_ASSEMBLED", "Your ship is not battle-ready");

    const [targetShip] = await tx
      .select()
      .from(ships)
      .where(and(eq(ships.playerId, target.id), eq(ships.active, true)))
      .for("update");
    if (!targetShip) throw new FleetError("PVP_GATES", "Target ship is not engageable");

    const leaderShip = assembled.find((a) => a.player.id === leader.id)!.ship;
    const violation = await checkPvpGates(tx, {
      attacker: leader,
      attackerShip: leaderShip,
      target,
      targetShip,
      sector,
      shipCatalog: input.shipCatalog,
      now,
    });
    if (violation) throw new FleetError("PVP_GATES", violation.message);
    // Aggressor immunity is now a GATE (see pvpGates.aggressorImmunityViolation),
    // so checkPvpGates above already rejected an immune leader — and every
    // other hostile surface inherits the same rule instead of each caller
    // remembering it. The explicit check that used to sit here is why this
    // path shipped exploitable in the first place.
    if (isPvpImmune(target.pvpImmuneUntil, now)) throw new FleetError("PVP_GATES", "Target is under immunity");

    const leaderTurnFields = await spendTurns(tx, leader, input.turnCost ?? TURN_COSTS.fleetStrike, now);
    // Attacking drops the cloak — every ship that fires, exactly as the solo
    // path drops the initiator's (combat.ts). A fleet strike used to be a way
    // to shoot from under a cloak indefinitely.
    for (const a of assembled) {
      await breakCloak(tx, a.player.id);
      await autoLaunch(tx, a.player.id); // a strike leaves no one landed (#407)
    }
    const leaderClass = input.shipCatalog.classes.find((c) => c.key === leaderShip.classKey) ?? input.shipCatalog.classes[0]!;
    const targetClass = input.shipCatalog.classes.find((c) => c.key === targetShip.classKey) ?? input.shipCatalog.classes[0]!;

    // ONE synthetic combined attacker: summed stats, leader's hull profile (v1).
    const combined = {
      fighters: assembled.reduce((s, a) => s + a.ship.fighters, 0),
      shields: assembled.reduce((s, a) => s + a.ship.shields, 0),
      torps: assembled.reduce((s, a) => s + a.ship.torps, 0),
      hull: assembled.reduce((s, a) => s + a.ship.hull, 0),
    };
    // Fighter-branch role perk (meta-social spec §6): the synthetic fleet
    // attacker fights with the LEADER's role, the defender with their own.
    const rolesConfig = await getRolesConfig(tx as never, leader.galaxyId);
    // #395 (next season): the galaxy's pinned PvP loot caps — legacy when unpinned.
    const hullEconomy = await getHullEconomyConfig(tx as never, leader.galaxyId);
    const attacker = buildPlayerParticipant({
      playerId: leader.id,
      alignmentScore: leader.alignment,
      xp: leader.xp,
      region: sector?.region ?? "middle",
      shipClass: leaderClass,
      ship: combined,
      credits: leader.credits,
      cargo: {},
      roleCombatBonus: fighterCombatBonus(rolesConfig, leader.stats as Record<string, number>),
      pvpCreditCap: pvpCreditCapFor(hullEconomy, leaderClass.tier),
    });
    const defenderCargoRows = await tx.select().from(shipCargo).where(eq(shipCargo.shipId, targetShip.id));
    const defenderCargo: Record<string, number> = {};
    for (const lot of defenderCargoRows) if (!lot.contraband) defenderCargo[lot.commodity] = (defenderCargo[lot.commodity] ?? 0) + lot.units;
    const defender = buildPlayerParticipant({
      playerId: target.id,
      alignmentScore: target.alignment,
      xp: target.xp,
      region: sector?.region ?? "middle",
      shipClass: targetClass,
      ship: targetShip,
      credits: target.credits,
      cargo: defenderCargo,
      roleCombatBonus: fighterCombatBonus(rolesConfig, target.stats as Record<string, number>),
      pvpCreditCap: pvpCreditCapFor(hullEconomy, targetClass.tier),
    });

    const result = resolveCombat(attacker, defender, { allowRetreat: true, rng: seededRng(seed) });
    const attackerWon = result.winner === "attacker";
    const escaped = result.winner === "escape";

    // Hull spec §3.4: the side's raw shield-directed damage redistributes by
    // real-stat share; each member's share runs the spill against their OWN
    // row — every member takes the loss flow; hull 0 destroys.
    const totalStats = combined.fighters + combined.shields + combined.torps + combined.hull || 1;
    const memberAttrition: FleetStrikeOutcome["memberAttrition"] = [];
    let leaderDestroyed = false;
    let defenderDestroyed = false;
    let defenderHullDamage = 0;
    if (!escaped) {
      for (const a of assembled) {
        const share = (a.ship.fighters + a.ship.shields + a.ship.torps + a.ship.hull) / totalStats;
        const spill = applyDamageWithHullSpill(
          { shields: a.ship.shields, hull: a.ship.hull },
          Math.floor(result.effects.damage.attacker * share)
        );
        const loss = {
          fighters: Math.floor(result.effects.attrition.attacker.fighters * share),
          shields: spill.shieldLoss,
          torps: Math.floor(result.effects.attrition.attacker.torpedoes * share),
          hull: spill.hullLoss,
        };
        memberAttrition.push({ playerId: a.player.id, ...loss, destroyed: spill.destroyed });
        if (spill.destroyed) {
          if (a.player.id === leader.id) leaderDestroyed = true;
          await destroyShipAndEjectPod(tx, { player: a.player, shipId: a.ship.id, cause: "fleet", now });
        } else {
          await tx
            .update(ships)
            .set({
              fighters: Math.max(0, a.ship.fighters - loss.fighters),
              shields: spill.shields,
              torps: Math.max(0, a.ship.torps - loss.torps),
              hull: spill.hull,
            })
            .where(eq(ships.id, a.ship.id));
        }
      }
      const defenderSpill = applyDamageWithHullSpill(
        { shields: targetShip.shields, hull: targetShip.hull },
        result.effects.damage.defender
      );
      defenderHullDamage = defenderSpill.hullLoss;
      defenderDestroyed = defenderSpill.destroyed;
      if (!defenderSpill.destroyed) {
        await tx
          .update(ships)
          .set({
            fighters: Math.max(0, targetShip.fighters - result.effects.attrition.defender.fighters),
            shields: defenderSpill.shields,
            torps: Math.max(0, targetShip.torps - result.effects.attrition.defender.torpedoes),
            hull: defenderSpill.hull,
          })
          .where(eq(ships.id, targetShip.id));
      }
      // Destruction (delete + pod) waits until looting has run — hull spec §5.
    }

    // Loot: win → corp bank (zero-sum); loss → defender loots the leader's wallet.
    let lootToCorp = 0;
    let leaderLoss = 0;
    let defenderBountyCredits = 0;
    let cargoToStarbase: Record<string, number> = {};
    // Consequences ride THE shared settlement path (playtest bugs #2/#4): a
    // fleet kill now moves alignment and the kill/death counters exactly like
    // a solo kill, and every immunity write STACKS instead of replacing a
    // purchased defense contract with the 2-minute post-loss window.
    const settlement = settleCombatOutcome({
      attacker: { alignment: leader.alignment, stats: leader.stats as Record<string, number>, pvpImmuneUntil: leader.pvpImmuneUntil },
      defender: { alignment: target.alignment, stats: target.stats as Record<string, number>, pvpImmuneUntil: target.pvpImmuneUntil },
      winner: result.winner,
      alignmentDelta: { attacker: result.effects.alignment.attackerDelta, defender: result.effects.alignment.defenderDelta },
      defenderDestroyed,
      attackerDestroyed: leaderDestroyed,
      now,
    });
    // The leader's pod (member loop above) already counted the death; the
    // leader's snapshot write below lands after it — fold it in. The target's
    // write lands BEFORE its own destruction, so it needs nothing.
    settlement.attacker.stats = withDeath(settlement.attacker.stats, leaderDestroyed);
    const targetPatch = settlement.defender!;
    const targetFields = {
      alignment: targetPatch.alignment,
      stats: targetPatch.stats,
      ...(targetPatch.pvpImmuneUntil ? { pvpImmuneUntil: targetPatch.pvpImmuneUntil } : {}),
    };
    if (attackerWon) {
      lootToCorp = Math.min(result.effects.loot.credits, target.credits);
      const [corp] = await tx.select().from(corps).where(eq(corps.id, fleet.corpId)).for("update");
      if (corp) {
        // ledger-exempt: fleet loot moves the target's wallet into the corp bank (PvP, zero-sum).
        await tx.update(corps).set({ bankCredits: corp.bankCredits + lootToCorp }).where(eq(corps.id, corp.id));
        // Corp ledger (gap #27): loot lands in a SHARED treasury, so the crew
        // sees where it came from — same tx as the credit write.
        if (lootToCorp > 0) {
          await writeCorpLedger(tx, {
            corpId: corp.id,
            galaxyId: corp.galaxyId,
            action: "fleet_loot",
            actorPlayerId: leader.id,
            actorHandle: leader.handle,
            amount: lootToCorp,
            targetPlayerId: target.id,
            targetHandle: target.handle,
            detail: { fleetId: fleet.id, balanceAfter: corp.bankCredits + lootToCorp },
          });
        }
      }
      // Credit movement is written as a DELTA, never as a re-stated snapshot:
      // this transaction touches two player rows and used to finish by writing
      // `leader.credits + bounty` from the PRE-transaction snapshot, which
      // silently reverted the loot debit whenever both rows were the same
      // player (self-strike) — minting the loot into the corp bank from
      // nothing. Deltas cannot mint no matter what order the writes land in.
      // ledger-exempt: the loot debit matching the corp-bank credit above (transfer).
      await tx
        .update(players)
        .set({ credits: sql`${players.credits} - ${lootToCorp}`, ...targetFields })
        .where(eq(players.id, target.id));
      // Cargo loot → the corp Starbase's storage; forfeited without one (v1).
      const lootCargo = result.effects.loot.cargo as Record<string, number>;
      const [starbase] = await tx
        .select()
        .from(planets)
        .innerJoin(players, eq(players.id, planets.ownerPlayerId))
        .where(and(eq(planets.galaxyId, leader.galaxyId), eq(planets.isStarbase, true), eq(players.corpId, fleet.corpId)))
        .limit(1);
      if (starbase && Object.keys(lootCargo).length > 0) {
        const storage = { ...(starbase.planets.storage as Record<string, number>) };
        const used = (storage.fuel ?? 0) + (storage.organics ?? 0) + (storage.equipment ?? 0) * 2;
        let free = Math.max(0, starbase.planets.storageCap - used);
        for (const [commodity, units] of Object.entries(lootCargo)) {
          const vol = commodity === "equipment" ? 2 : 1;
          const take = Math.min(units, Math.floor(free / vol));
          if (take <= 0) continue;
          free -= take * vol;
          storage[commodity] = (storage[commodity] ?? 0) + take;
          cargoToStarbase[commodity] = take;
          // Deduct from the target's real cargo.
          const [lot] = await tx
            .select()
            .from(shipCargo)
            .where(and(eq(shipCargo.shipId, targetShip.id), eq(shipCargo.commodity, commodity), eq(shipCargo.contraband, false)))
            .limit(1);
          if (lot) {
            if (lot.units - take <= 0) {
              await tx.delete(shipCargo).where(and(eq(shipCargo.shipId, targetShip.id), eq(shipCargo.commodity, commodity), eq(shipCargo.contraband, false)));
            } else {
              await tx
                .update(shipCargo)
                .set({ units: lot.units - take })
                .where(and(eq(shipCargo.shipId, targetShip.id), eq(shipCargo.commodity, commodity), eq(shipCargo.contraband, false)));
            }
          }
        }
        await tx.update(planets).set({ storage }).where(eq(planets.id, starbase.planets.id));
      }
      // Bounties on a fleet kill go to the LEADER (matching solo collection):
      // player-posted head money pays the leader's wallet now; faction bounties
      // become the leader's PERSONAL claims (item 18) — fleet loot goes to the
      // corp bank, but registry claims are never corp property.
      const collected = input.bounty
        ? await collectBountiesOnWin(tx, {
            galaxyId: leader.galaxyId,
            loserPlayerId: target.id,
            loserHandle: target.handle,
            winnerPlayerId: leader.id,
            now,
          })
        : { credits: 0, claims: [], heads: 0 };
      const bountyCollected = collected.credits;
      // Bounty Hunters counters (guide §19): heads at the win, player-posted
      // cash now; faction claim credits count at redemption. The kill counter
      // and the alignment hit come from the settlement — a fleet strike is a
      // murder on the record just like a solo one.
      const leaderStats = { ...settlement.attacker.stats };
      if (collected.heads > 0) leaderStats.bountiesCollected = (leaderStats.bountiesCollected ?? 0) + collected.heads;
      if (collected.credits > 0) {
        leaderStats.totalBountyCreditsEarned = (leaderStats.totalBountyCreditsEarned ?? 0) + collected.credits;
      }
      // THE one XP path (progression §3) — fleet XP went raw before, and the
      // level must come off the SEASON curve (applyXpGain), not the default one.
      const progression = await getProgressionConfig(tx as never, leader.galaxyId);
      // The season dial was MISSING here too (see repos/npc.ts): fleet strikes
      // awarded unscaled XP while every other faucet scaled.
      const xpMultiplier = await getXpMultiplier(tx as never, leader.galaxyId);
      const gain = applyXpGain(
        leader,
        Math.floor(Math.max(0, result.effects.reputation.attackerGain) * 0.5),
        "combat",
        progression,
        xpMultiplier,
        now
      );
      await recordXpDaily(tx as never, {
        galaxyId: leader.galaxyId,
        playerId: leader.id,
        source: "combat",
        gained: gain.gained,
      });
      // ledger-exempt: player-posted bounty cash is escrow paid out (transfer); fleet XP only.
      await tx
        .update(players)
        .set({
          ...leaderTurnFields,
          ...(leaderDestroyed ? { turns: 0 } : {}),
          credits: sql`${players.credits} + ${bountyCollected}`,
          xp: gain.xp,
          level: gain.level,
          alignment: settlement.attacker.alignment,
          stats: leaderStats,
          ...(settlement.attacker.pvpImmuneUntil ? { pvpImmuneUntil: settlement.attacker.pvpImmuneUntil } : {}),
        })
        .where(eq(players.id, leader.id));
    } else if (escaped) {
      await tx
        .update(players)
        .set({
          ...leaderTurnFields,
          alignment: settlement.attacker.alignment,
          stats: settlement.attacker.stats,
          ...(settlement.attacker.pvpImmuneUntil ? { pvpImmuneUntil: settlement.attacker.pvpImmuneUntil } : {}),
        })
        .where(eq(players.id, leader.id));
      await tx.update(players).set(targetFields).where(eq(players.id, target.id));
    } else {
      leaderLoss = Math.min(result.effects.loot.credits, leader.credits);
      // Bounties are collected in BOTH directions (conflict spec §2, ruling
      // 2026-09-22): a defender who beats a fleet collects the LEADER's
      // bounties — the leader is the one who is on the record (settlement,
      // leaderLoss). Same path, same guards as the fleet-win branch above.
      if (input.bounty && result.winner === "defender") {
        const collected = await collectBountiesOnWin(tx, {
          galaxyId: leader.galaxyId,
          loserPlayerId: leader.id,
          loserHandle: leader.handle,
          winnerPlayerId: target.id,
          now,
        });
        defenderBountyCredits = collected.credits;
        if (collected.heads > 0) targetFields.stats.bountiesCollected = (targetFields.stats.bountiesCollected ?? 0) + collected.heads;
        if (collected.credits > 0) {
          targetFields.stats.totalBountyCreditsEarned = (targetFields.stats.totalBountyCreditsEarned ?? 0) + collected.credits;
        }
      }
      // ledger-exempt: the losing leader's wallet loot goes to the defender (PvP, zero-sum).
      await tx
        .update(players)
        .set({
          ...leaderTurnFields,
          ...(leaderDestroyed ? { turns: 0 } : {}),
          credits: sql`${players.credits} - ${leaderLoss}`,
          alignment: settlement.attacker.alignment,
          stats: settlement.attacker.stats,
          ...(settlement.attacker.pvpImmuneUntil ? { pvpImmuneUntil: settlement.attacker.pvpImmuneUntil } : {}),
        })
        .where(eq(players.id, leader.id));
      // ledger-exempt: defender receives the leader's loot + player-bounty escrow (transfer).
      await tx
        .update(players)
        .set({ credits: sql`${players.credits} + ${leaderLoss + defenderBountyCredits}`, ...targetFields })
        .where(eq(players.id, target.id));
    }

    // Defender destruction runs AFTER looting (hull spec §5).
    if (defenderDestroyed) {
      await destroyShipAndEjectPod(tx, { player: target, shipId: targetShip.id, cause: "fleet", now });
    }

    await tx.insert(combatLogs).values({
      galaxyId: leader.galaxyId,
      sectorNumber: leader.sectorNumber,
      attackerPlayerId: leader.id,
      defenderPlayerId: target.id,
      kind: "fleet",
      outcome: { seed, winner: result.winner, calculations: result.calculations, fleetSize: assembled.length, lootToCorp, leaderLoss, cargoToStarbase, defenderBountyCredits },
      occurredAt: now,
    });
    await tx.insert(outboxEvents).values({
      galaxyId: leader.galaxyId,
      playerId: leader.id,
      eventType: "FleetCombatResolved",
      payload: { winner: result.winner, fleetSize: assembled.length, targetPlayerId: target.id, targetHandle: target.handle, lootToCorp },
    });

    return {
      winner: result.winner,
      seed,
      lootToCorp,
      leaderLoss,
      memberAttrition,
      defender: { handle: target.handle, hullDamage: defenderHullDamage, destroyed: defenderDestroyed },
    };
  });
}
