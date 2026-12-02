/**
 * NPC encounter service — conflict spec §6. Rolls ephemeral spawns on entry
 * (density-capped, region/territory-gated), resolves pirate ambushes inline
 * (no flee), and files non-aggressive contacts as pending combat with a TTL.
 *
 * Deviation from v1 noted: confirm re-resolves with the STORED SEED against
 * current state (v1 stored the pre-rolled outcome doc); same determinism,
 * one source of truth for effect application.
 */
import { and, eq, sql as dsql } from "drizzle-orm";
import { combatLogs, galaxies, npcs, outboxEvents, pendingCombat, players, sectors, shipCargo, ships, type Db } from "@bbs/db";
import { recordNpcEncounter } from "./encounterTelemetry.js";
import {
  applyDamageWithHullSpill,
  applyNpcAttrition,
  boostCredits,
  buildNpcParticipant,
  buildPlayerParticipant,
  effectiveHoldsOf,
  factionSideOf,
  isPvpImmune,
  npcAttritionOf,
  npcLootCredits,
  resolveCombat,
  rollAggression,
  rollEncounter,
  rollForcedEncounter,
  seededRng,
  wavesThroughPatrols,
  type NamedNpcBehavior,
  type NpcTablesConfig,
  type Region,
  type ShipCatalog,
} from "@bbs/domain";
import type { PlayerRow } from "./players.js";
import { destroyShipAndEjectPod } from "./destruction.js";
import { countNpcWin } from "./pvpSettlement.js";
import { runPatrolScan, type PatrolScanReport } from "./smuggling.js";
import type { ContrabandCatalog, MarketCatalog, SmugglingConfig, StatBlock } from "@bbs/domain";
import {
  applyAlignmentDeed,
  baneInsigniaFor,
  fighterCombatBonus,
  maxStatsFor,
  normalizeTech,
  npcKillStanding,
  npcKillStandingLoss,
  qualifiesVoidScarred,
} from "@bbs/domain";
import { getFactionConfig, getMercenariesConfig, getProgressionConfig, getRolesConfig, getXpMultiplier } from "./config.js";
import { dispatchEventAction } from "./events.js";
import { desertOnLoss, retinueBonusFor } from "./mercs.js";
import { applyXpGain, recordXpDaily } from "../util/xp.js";
import { wrongedFactionShootsOnSight } from "./bounty.js";
import { recordCreditFlow } from "@bbs/jobs";

/** Everything a PATROL customs scan needs (smuggling spec §4). */
export interface CustomsContext {
  catalog: ContrabandCatalog;
  market: MarketCatalog;
  config: SmugglingConfig;
  shipCatalog: ShipCatalog;
  autoBribe: boolean;
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Take the NPC row's write lock before a kill/despawn settles (open-items #8,
 * mirroring `lockPlanet` in planets.ts).
 *
 * Every site that flips `npcs.alive` used to read the row on an unlocked
 * snapshot, so two captains could both see `alive: true`, both settle, and the
 * roster would pay its head money twice and mint two copies of a "unique" Bane
 * (`grantInsignia` de-dupes per PLAYER, which is no help across two players).
 * The lock serializes them; the loser wakes to `alive: false` and its caller
 * decides whether that is an error or a fall-through.
 *
 * Returns null when the row is gone or already dead — CALLERS MUST re-check,
 * because the pre-lock read is stale by definition under READ COMMITTED.
 *
 * Lock order: the acting PLAYER row is always taken first, the npc row after.
 * Ships are player-private, so they can never be the second edge of a cycle —
 * the npc row is the only lock two different captains contend for, and holding
 * it second means nobody can be waiting on it while holding ours.
 */
export async function lockNpc(tx: Tx, npcId: string): Promise<typeof npcs.$inferSelect | null> {
  const [row] = await tx.select().from(npcs).where(eq(npcs.id, npcId)).for("update");
  if (!row || !row.alive) return null;
  return row;
}

/**
 * Named-NPC kill settlement — ONE path for every kill site (ambush + initiated
 * combat). Emits the PUBLIC feed event, hands out the head-money bounty and
 * any behavior-flagged contraband drop (Blackline Kord). Returns the bounty
 * instead of writing credits: each caller folds it into its single player
 * credit write (combat.ts would otherwise clobber a direct update).
 */
export async function settleNamedNpcKill(
  tx: Tx,
  input: {
    npc: typeof npcs.$inferSelect;
    killer: { id: string; handle: string; galaxyId: string };
    /** The killer's active ship — contraband drop target (null = no drop). */
    ship: { id: string; classKey: string; holds: number; upgrades: unknown } | null;
    shipCatalog: ShipCatalog;
  }
): Promise<{ bounty: number; contraband: { key: string; units: number } | null }> {
  if (!input.npc.named) return { bounty: 0, contraband: null };
  const behavior = (input.npc.behavior ?? {}) as NamedNpcBehavior;

  // Contraband drop (behavior flag): clamped to the killer's free holds.
  let contraband: { key: string; units: number } | null = null;
  if (behavior.contrabandDrop && behavior.contrabandDrop.units > 0 && input.ship) {
    const cargo = await tx.select().from(shipCargo).where(eq(shipCargo.shipId, input.ship.id));
    const used = cargo.reduce((sum, lot) => sum + lot.units, 0);
    const capacity = effectiveHoldsOf(
      input.shipCatalog.classes.find((c) => c.key === input.ship!.classKey),
      input.ship as never
    );
    const units = Math.min(behavior.contrabandDrop.units, Math.max(0, capacity - used));
    if (units > 0) {
      await tx
        .insert(shipCargo)
        .values({ shipId: input.ship.id, commodity: behavior.contrabandDrop.key, units, contraband: true })
        .onConflictDoUpdate({
          target: [shipCargo.shipId, shipCargo.commodity, shipCargo.contraband],
          set: { units: dsql`${shipCargo.units} + ${units}` },
        });
      contraband = { key: behavior.contrabandDrop.key, units };
    }
  }

  // Season insignia: mint "«Name»'s Bane" for the killer — first killer only,
  // one per named NPC per season (the row stays dead, so the kill path can
  // never re-fire; the (playerId, key) uniqueness backstops it anyway).
  {
    const { grantInsignia } = await import("@bbs/jobs");
    const bane = baneInsigniaFor(input.npc);
    await grantInsignia(tx as never, {
      galaxyId: input.killer.galaxyId,
      playerId: input.killer.id,
      key: bane.key,
      label: bane.label,
      grantedBy: "kill",
    });
  }

  // Public feed post — a roster kill is season news (once per season by design:
  // the row stays dead, so this can never double-fire).
  await tx.insert(outboxEvents).values({
    galaxyId: input.killer.galaxyId,
    playerId: null, // public
    eventType: "NamedNpcDefeated",
    payload: {
      npcId: input.npc.id,
      name: input.npc.name,
      title: input.npc.title,
      npcType: input.npc.npcType,
      tier: input.npc.tier,
      bounty: input.npc.bounty,
      killerPlayerId: input.killer.id,
      killerHandle: input.killer.handle,
    },
  });
  return { bounty: input.npc.bounty, contraband };
}

export interface NpcEncounterReport {
  npcId: string;
  npcName: string;
  npcType: string;
  tier: number;
  aggressive: boolean;
  /** Present when the NPC ambushed (resolved immediately). */
  ambush: {
    winner: "npc" | "player" | "none";
    damageTaken: { fighters: number; shields: number; torps: number; hull: number };
    shipDestroyed: boolean;
    lootCredits: number;
    xpGained: number;
    /**
     * Pre-fight snapshot + odds from the resolver, PLAYER's perspective (the
     * NPC is the resolver attacker). null only when there was no ship.
     */
    recap: {
      winProbability: number;
      you: { ship: StatBlock; power: number };
      npc: { ship: StatBlock; attrition: StatBlock; power: number };
    } | null;
  } | null;
  /** Present when non-aggressive: commit via combat.confirm before it expires. */
  pendingExpiresAt: string | null;
  /** Customs scan outcome on PATROL contact (smuggling spec §4). */
  customs: PatrolScanReport | null;
}

/**
 * Entry-point encounter roll. Call INSIDE the move/warp transaction after
 * location write + ordnance triggers. Returns null on no contact.
 */
export async function maybeEncounter(
  tx: Tx,
  input: {
    player: PlayerRow;
    tables: NpcTablesConfig;
    shipCatalog: ShipCatalog;
    rng: () => number;
    now: Date;
    /** Present when the smuggling module is live: PATROL contacts run customs (spec §4). */
    customs?: CustomsContext;
    /**
     * Warp interruption: something stopped you, so the rate gate is skipped
     * and density caps are ignored — the contact must materialize. Territory
     * blocks / zeroed regions / safe zones still suppress (and the warp loop
     * should not truncate onto those hops). Patrol writ/transponder excludes
     * PATROL up front instead of spawn-then-delete. Aggression is IDENTICAL
     * to plain moves — real alignment plus the bounty shoot-on-sight override.
     */
    forceSpawn?: boolean;
  }
): Promise<NpcEncounterReport | null> {
  const { player, tables, rng, now } = input;

  // Combat immunity suppresses ALL NPC encounters — named bosses included
  // (2026-08-02 ruling, prod feedback). Covers both the purchased defense
  // contract and the 2-minute post-loss window (no respawn insta-ambush).
  if (isPvpImmune(player.pvpImmuneUntil, now)) return null;

  const [sector] = await tx
    .select()
    .from(sectors)
    .where(and(eq(sectors.galaxyId, player.galaxyId), eq(sectors.number, player.sectorNumber)))
    .limit(1);
  if (!sector || sector.safeZone) return null;

  // Named boss gate (living world): a resident alwaysAmbush NPC (Grim Tally)
  // jumps EVERY arrival, regardless of the target's alignment — before any
  // ordinary encounter roll.
  const residents = await tx
    .select()
    .from(npcs)
    .where(
      and(
        eq(npcs.galaxyId, player.galaxyId),
        eq(npcs.sectorNumber, player.sectorNumber),
        eq(npcs.alive, true),
        eq(npcs.named, true)
      )
    );
  const candidate = residents.find((n) => ((n.behavior ?? {}) as NamedNpcBehavior).alwaysAmbush);
  // FOR UPDATE (open-items #8): the read above is an unlocked snapshot, so two
  // captains arriving at Grim Tally's sector at once both saw `alive: true` and
  // both settled the kill — double head money, two "unique" Banes. Re-read the
  // one row we're about to fight under a lock and re-check `alive`: the loser
  // wakes to a corpse and falls through to the ordinary encounter roll.
  const butcher = candidate ? await lockNpc(tx, candidate.id) : null;
  if (butcher) {
    const ambush = await resolveAmbush(tx, {
      player,
      npcRow: butcher,
      tables,
      shipCatalog: input.shipCatalog,
      region: sector.region,
      seed: Math.floor(rng() * 2 ** 31),
      now,
    });
    return {
      npcId: butcher.id,
      npcName: butcher.name,
      npcType: butcher.npcType,
      tier: butcher.tier,
      aggressive: true,
      ambush,
      pendingExpiresAt: null,
      customs: null,
    };
  }

  const [galaxy] = await tx.select({ config: galaxies.config }).from(galaxies).where(eq(galaxies.id, player.galaxyId));
  const galaxyRate = Number(
    ((galaxy?.config as { combat?: { npcEncounterRate?: number } })?.combat?.npcEncounterRate ?? tables.referenceEncounterRate)
  );

  const countRows = await tx
    .select({ npcType: npcs.npcType, n: dsql<number>`count(*)::int` })
    .from(npcs)
    .where(and(eq(npcs.galaxyId, player.galaxyId), eq(npcs.sectorNumber, player.sectorNumber), eq(npcs.alive, true)))
    .groupBy(npcs.npcType);
  const sectorCounts = Object.fromEntries(countRows.map((r) => [r.npcType, r.n]));

  // Patrol wave-through (writ / fed transponder): for forceSpawn, exclude
  // PATROL before the roll so we never insert-then-delete. Ordinary arrivals
  // still spawn-then-wave below (same live behavior as move).
  const [activeShip] = await tx
    .select({ upgrades: ships.upgrades, classKey: ships.classKey })
    .from(ships)
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
    .limit(1);
  const wavesPatrols =
    wavesThroughPatrols(input.shipCatalog.classes.find((c) => c.key === activeShip?.classKey)) ||
    (!!normalizeTech(activeShip?.upgrades).modules.patrol_transponder && factionSideOf(player.alignment) === "federation");

  const site = { region: sector.region as Region, territory: sector.territory };
  const roll = input.forceSpawn
    ? rollForcedEncounter(tables, site, sectorCounts, rng, {
        ignoreDensity: true,
        ...(wavesPatrols ? { excludeTypes: ["PATROL"] as const } : {}),
      })
    : rollEncounter(tables, site, galaxyRate, sectorCounts, rng);
  if (!roll) return null;

  const [npc] = await tx
    .insert(npcs)
    .values({
      galaxyId: player.galaxyId,
      name: roll.template.name,
      npcType: roll.npcType,
      tier: roll.template.tier,
      sectorNumber: player.sectorNumber,
      stats: roll.stats,
    })
    .returning();

  // Ordinary arrivals: patrols wave members through after spawn. Force-spawn
  // already excluded PATROL above when wavesPatrols is set.
  if (!input.forceSpawn && roll.npcType === "PATROL" && wavesPatrols) {
    await tx.delete(npcs).where(eq(npcs.id, npc!.id)); // never materializes
    return null;
  }

  // Customs scan on patrol contact (smuggling spec §4) — before any combat flow.
  let customs: PatrolScanReport | null = null;
  // Every scan (clean or not) writes the player row; anything downstream that
  // writes the row again must start from the POST-scan truth or it silently
  // reverts the scan's alignment/stats.
  let currentPlayer = player;
  if (roll.npcType === "PATROL" && input.customs) {
    customs = await runPatrolScan(tx, {
      player,
      catalog: input.customs.catalog,
      market: input.customs.market,
      config: input.customs.config,
      shipCatalog: input.customs.shipCatalog,
      autoBribe: input.customs.autoBribe,
      rng,
      now,
    });
    if (customs.scanned) {
      const [fresh] = await tx.select().from(players).where(eq(players.id, player.id));
      if (fresh) currentPlayer = fresh;
    }
  }

  let aggressive = rollAggression(tables, roll.npcType, player, sector.territory, rng);
  // Bounty heat override (spec §7, #415): the wronged faction shoots on
  // sight while a warrant is live and your cooled heat is above the threshold.
  if (!aggressive && roll.npcType === "PATROL") {
    aggressive = await wrongedFactionShootsOnSight(tx, currentPlayer, "federation", now);
  }
  if (!aggressive && roll.npcType === "PIRATE") {
    aggressive = await wrongedFactionShootsOnSight(tx, currentPlayer, "pirate_syndicate", now);
  }
  if (!aggressive) {
    const expiresAt = new Date(now.getTime() + tables.pendingTtlMinutes * 60_000);
    const seed = Math.floor(rng() * 2 ** 31);
    await tx
      .insert(pendingCombat)
      .values({ playerId: player.id, npcId: npc!.id, seed, expiresAt })
      .onConflictDoUpdate({
        target: pendingCombat.playerId,
        set: { npcId: npc!.id, seed, expiresAt, createdAt: now, resolution: null },
      });
    await recordNpcEncounter(tx, { galaxyId: player.galaxyId, playerId: player.id, outcome: "hail", now });
    return {
      npcId: npc!.id,
      npcName: npc!.name,
      npcType: roll.npcType,
      tier: roll.template.tier,
      aggressive: false,
      ambush: null,
      pendingExpiresAt: expiresAt.toISOString(),
      customs,
    };
  }

  const ambush = await resolveAmbush(tx, {
    player: currentPlayer,
    npcRow: npc!,
    tables,
    shipCatalog: input.shipCatalog,
    region: sector.region,
    seed: Math.floor(rng() * 2 ** 31),
    now,
  });
  return {
    npcId: npc!.id,
    npcName: npc!.name,
    npcType: roll.npcType,
    tier: roll.template.tier,
    aggressive: true,
    ambush,
    pendingExpiresAt: null,
    customs,
  };
}

/** Pirate ambush: NPC attacks, player cannot flee (v1 auto-aggressive commit). */
async function resolveAmbush(
  tx: Tx,
  input: {
    player: PlayerRow;
    npcRow: typeof npcs.$inferSelect;
    tables: NpcTablesConfig;
    shipCatalog: ShipCatalog;
    region: (typeof sectors.$inferSelect)["region"];
    seed: number;
    now: Date;
  }
): Promise<NonNullable<NpcEncounterReport["ambush"]>> {
  const { player, npcRow, seed, now } = input;
  const [ship] = await tx
    .select()
    .from(ships)
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
    .for("update");
  if (!ship) return { winner: "none", damageTaken: { fighters: 0, shields: 0, torps: 0, hull: 0 }, shipDestroyed: false, lootCredits: 0, xpGained: 0, recap: null };

  const shipClass = input.shipCatalog.classes.find((c) => c.key === ship.classKey) ?? input.shipCatalog.classes[0]!;
  const cargoRows = await tx.select().from(shipCargo).where(eq(shipCargo.shipId, ship.id));
  const cargoMap: Record<string, number> = {};
  for (const lot of cargoRows) if (!lot.contraband) cargoMap[lot.commodity] = (cargoMap[lot.commodity] ?? 0) + lot.units;

  const npcParticipant = buildNpcParticipant({
    npcId: npcRow.id,
    npcType: npcRow.npcType,
    tier: npcRow.tier,
    region: input.region,
    stats: npcRow.stats as Record<string, number>,
  });
  // Fighter-branch role perk (meta-social spec §6) — ambush defense included.
  const rolesConfig = await getRolesConfig(tx as never, player.galaxyId);
  // §2.4: an ambush is by construction NPC-vs-player, so the retinue rides.
  const mercsConfig = await getMercenariesConfig(tx as never, player.galaxyId);
  const retinueBonus = await retinueBonusFor(tx, player.id, mercsConfig);
  const playerParticipant = buildPlayerParticipant({
    playerId: player.id,
    alignmentScore: player.alignment,
    xp: player.xp,
    region: input.region,
    shipClass,
    ship,
    credits: player.credits,
    cargo: cargoMap,
    roleCombatBonus: fighterCombatBonus(rolesConfig, player.stats as Record<string, number>),
    retinueBonus,
  });

  const result = resolveCombat(npcParticipant, playerParticipant, { allowRetreat: false, rng: seededRng(seed) });
  const playerWon = result.winner === "defender";
  const attrition = result.effects.attrition.defender;
  // Hull spec §3.2: the raw shield-directed damage lands on the ROW via the spill.
  const spill = applyDamageWithHullSpill({ shields: ship.shields, hull: ship.hull }, result.effects.damage.defender);

  let lootCredits = 0;
  let xpGained = 0;
  if (playerWon) {
    await tx
      .update(npcs)
      .set({ alive: false, killedByPlayerId: player.id, killedAt: now })
      .where(eq(npcs.id, npcRow.id));
    lootCredits = npcLootCredits(input.tables, npcRow.npcType, npcRow.tier, seededRng(seed + 1));
    // Named roster kill: head money + public feed event + behavior drops.
    const named = await settleNamedNpcKill(tx, {
      npc: npcRow,
      killer: { id: player.id, handle: player.handle, galaxyId: player.galaxyId },
      ship,
      shipCatalog: input.shipCatalog,
    });
    lootCredits += named.bounty;
    lootCredits = boostCredits(lootCredits, player.boosters, now); // Credit Booster (NPC loot + head money)
    const progression = await getProgressionConfig(tx as never, player.galaxyId);
    // The season dial was MISSING here: NPC kills awarded unscaled XP while
    // every other faucet scaled, so turning it skewed the mix (100-ladder
    // proposal, 2026-08-15).
    const xpMultiplier = await getXpMultiplier(tx as never, player.galaxyId);
    const gain = applyXpGain(
      player,
      Math.floor(Math.max(0, result.effects.reputation.defenderGain) * 0.5),
      "combat",
      progression,
      xpMultiplier,
      now
    );
    xpGained = gain.gained;
    await recordXpDaily(tx as never, {
      galaxyId: player.galaxyId,
      playerId: player.id,
      source: "combat",
      gained: gain.gained,
    });
    const stats = { ...(player.stats as Record<string, number>) };
    countNpcWin(stats); // kills + npcWins, ONE helper (#582)
    if (input.npcRow.npcType === "PIRATE") stats.pirateKills = (stats.pirateKills ?? 0) + 1;
    if (input.npcRow.npcType === "PATROL") stats.federationKills = (stats.federationKills ?? 0) + 1;
    // Factions spec §3: ambush kills earn/bleed standing exactly like
    // player-initiated kills (combat.ts) — enemy faction pays, victim's
    // faction remembers.
    const victimFaction = npcRow.npcType === "PIRATE" ? "pirate" : npcRow.npcType === "PATROL" ? "federation" : null;
    const standing = { ...((player.standing ?? {}) as Record<string, number>) };
    if (victimFaction) {
      const factions = await getFactionConfig(tx as never, player.galaxyId);
      const beneficiary = victimFaction === "pirate" ? "federation" : "pirate";
      standing[beneficiary] = (standing[beneficiary] ?? 0) + npcKillStanding(npcRow.tier, factions);
      standing[victimFaction] = Math.max(0, (standing[victimFaction] ?? 0) - npcKillStandingLoss(npcRow.tier, factions));
    }
    // Self-defense alignment (resolver §alignment): beating off a PIRATE
    // aggressor pays the defender — one of the lawful ramp's few passive
    // earners. The resolver owns the rule; we only persist what it returned.
    const defenderAlignmentDelta = result.effects.alignment.defenderDelta;
    await tx
      .update(players)
      .set({
        credits: player.credits + lootCredits,
        // v2.0.8 progression wave: XP/level come from the ONE applyXpGain
        // helper (universal multiplier + level gates), not a local levelForXp.
        xp: gain.xp,
        level: gain.level,
        stats,
        standing,
        ...(defenderAlignmentDelta !== 0
          ? { alignment: applyAlignmentDeed(player.alignment, defenderAlignmentDelta) }
          : {}),
      })
      .where(eq(players.id, player.id));
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "npc_loot", amount: lootCredits, now });
    // Missions/goals stream: an encounter win IS an NPC kill — same action,
    // same shape, as the player-initiated path in combat.ts. Without this,
    // ambush/warp-interruption kills counted in stats but never advanced a
    // single goal or event objective.
    await dispatchEventAction(tx, player, "npc_defeated", { metadata: { npcType: npcRow.npcType } }, now);
  } else if (npcAttritionOf(input.tables).persistent) {
    // Persistent NPC attrition (2026-08-04 balance ruling): the ambusher keeps
    // the damage it took, so surviving a boss actually softens it.
    const wounded = applyNpcAttrition(npcRow.stats as Record<string, number>, {
      fighters: result.effects.attrition.attacker.fighters,
      torps: result.effects.attrition.attacker.torpedoes,
      shields: result.effects.damage.attacker,
    });
    if (wounded) await tx.update(npcs).set({ stats: wounded }).where(eq(npcs.id, npcRow.id));
  }

  if (spill.destroyed) {
    // Hull hit 0 — destruction + escape pod (hull spec §5/§6, shared path).
    // The pod stamps respawn immunity (playtest bug #5) — an NPC kill left the
    // victim exposed on arrival with 0 turns before.
    await destroyShipAndEjectPod(tx, { player, shipId: ship.id, cause: "npc_ambush", now });
  } else {
    await tx
      .update(ships)
      .set({
        fighters: Math.max(0, ship.fighters - attrition.fighters),
        shields: spill.shields,
        torps: Math.max(0, ship.torps - attrition.torpedoes),
        hull: spill.hull,
      })
      .where(eq(ships.id, ship.id));
    // Season insignia: surviving ANY combat below 10% max hull scars you.
    const maxHull = maxStatsFor(shipClass, normalizeTech(ship.upgrades)).hull;
    if (qualifiesVoidScarred(spill.hull, maxHull)) {
      const { grantInsignia } = await import("@bbs/jobs");
      await grantInsignia(tx as never, {
        galaxyId: player.galaxyId,
        playerId: player.id,
        key: "void_scarred",
        grantedBy: "kill",
      });
    }
  }

  // §2.3 desert-on-loss — losing the ambush ends the contract.
  if (!playerWon) await desertOnLoss(tx, player, mercsConfig);

  // The fight record (2026-10-08): ambushes were the one resolved fight that
  // never reached combat_logs, so a captain's history missed every ambush —
  // including the deaths it caused. The NPC is the aggressor: no attacker
  // player, the ambushed captain on the defender side.
  await tx.insert(combatLogs).values({
    galaxyId: player.galaxyId,
    sectorNumber: player.sectorNumber,
    attackerPlayerId: null,
    defenderPlayerId: player.id,
    npcId: npcRow.id,
    kind: "ambush",
    outcome: {
      seed,
      winner: result.winner,
      calculations: result.calculations,
      effects: result.effects,
      lootCredits,
      shipDestroyed: spill.destroyed,
    },
    occurredAt: now,
  });

  await tx.insert(outboxEvents).values({
    galaxyId: player.galaxyId,
    playerId: player.id,
    eventType: "NpcAmbush",
    payload: { npcId: npcRow.id, npcType: npcRow.npcType, winner: playerWon ? "player" : "npc", seed },
  });
  await recordNpcEncounter(tx, { galaxyId: player.galaxyId, playerId: player.id, outcome: "ambush", now });

  return {
    winner: playerWon ? "player" : "npc",
    damageTaken: { fighters: attrition.fighters, shields: spill.shieldLoss, torps: attrition.torpedoes, hull: spill.hullLoss },
    shipDestroyed: spill.destroyed,
    lootCredits,
    xpGained,
    recap: {
      // The resolver's winProbability is the ATTACKER's (the NPC's).
      winProbability: 1 - result.calculations.winProbability,
      you: { ship: result.preCombat.defender, power: result.calculations.defenderPower },
      npc: {
        ship: result.preCombat.attacker,
        attrition: result.effects.attrition.attacker,
        power: result.calculations.attackerPower,
      },
    },
  };
}

/** The player's live pending contact, if any (expired rows are lazily purged). */
export async function getPendingCombat(db: Db, playerId: string, now = new Date()) {
  const [row] = await db.select().from(pendingCombat).where(eq(pendingCombat.playerId, playerId)).limit(1);
  if (!row) return null;
  if (row.expiresAt <= now) {
    await db.delete(pendingCombat).where(eq(pendingCombat.playerId, playerId));
    return null;
  }
  return row;
}

export async function clearPendingCombat(tx: Tx | Db, playerId: string): Promise<void> {
  await tx.delete(pendingCombat).where(eq(pendingCombat.playerId, playerId));
}

/**
 * The player's pending contact, resolved and PROVEN still real: not expired,
 * the NPC still alive, and still standing in the player's own sector. A stale
 * row is deleted on the way out, so the caller can treat `null` as "there is
 * nothing to act on" and the client stops being told otherwise.
 *
 * `combat.pending` used to filter on `npc.alive` alone. A pending row survives
 * movement by design, so walking away left the prompt on screen — and
 * `combat.confirm` could not clear it either, because `initiateCombat` throws
 * NOT_HERE *before* `clearPendingCombat` runs. The result was an
 * un-dismissable encounter card for the whole 10-minute TTL. #213 fixed the
 * `diplomacy.*` half of exactly this (lockPendingEncounter); this is the
 * combat half, held to the same rule.
 */
export async function resolveLivePendingEncounter(
  db: Db,
  player: Pick<PlayerRow, "id" | "galaxyId" | "sectorNumber">,
  now = new Date()
): Promise<{ row: typeof pendingCombat.$inferSelect; npc: typeof npcs.$inferSelect } | null> {
  const row = await getPendingCombat(db, player.id, now);
  if (!row) return null;
  const [npc] = await db.select().from(npcs).where(eq(npcs.id, row.npcId)).limit(1);
  if (!npc || !npc.alive || npc.galaxyId !== player.galaxyId || npc.sectorNumber !== player.sectorNumber) {
    await clearPendingCombat(db, player.id);
    return null;
  }
  return { row, npc };
}
