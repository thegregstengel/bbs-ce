/**
 * Nav repository — movement, sector views, scans over @bbs/db.
 * Port of v1 nav/moveV1 + scanV1 + wormholeTransitV1 semantics. Entry hooks
 * (mines/NPCs/hazard damage/cloak) are live; streaks land with their module —
 * see @bbs/domain nav.ts header.
 *
 * Locking: every mutation SELECTs the player row FOR UPDATE, so turn spend
 * and location writes serialize per player.
 */
import { and, desc, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";

/** cloakedUntil < now() — cloak lapsed. */
function dsqlLt(column: unknown) {
  return lt(column as never, new Date() as never);
}
import {
  deployables,
  galaxies,
  hazards,
  landmarks,
  npcs,
  outboxEvents,
  planets,
  players,
  presenceSessions,
  ports,
  sectorLinks,
  sectorVisits,
  sectors,
  ships,
  stations,
  tradingPosts,
  wormholes,
  type Db,
} from "@bbs/db";
import {
  applyDamageWithHullSpill,
  rollHazardDamage,
  type HazardDamageConfig,
  MOVE_TURN_COST,
  WORMHOLE_TURN_COST,
  bearingFromDelta,
  deployableDetectionLevel,
  explorationXp,
  isCloaked,
  isPvpImmune,
  resolveWormholeExit,
  scanTurnCost,
  seesThroughCloaks,
  canWarpToSector,
  starNavDetailTier,
  starNavRange,
  starNavSeesGhostContacts,
  warpTurnCost,
  type DetailTier,
  type LimpetConfig,
} from "@bbs/domain";
import {
  decorateHandle,
  explorerWarpDiscount,
  canForceWarpInterruptEncounter,
  factionSideOf,
  sensorScanBonus,
  scanRangeCap,
  warpInterruptPerHopRate,
  wavesThroughPatrols,
  type NpcTablesConfig,
  type OrdnanceCatalog,
  type Region,
  type ShipCatalog,
} from "@bbs/domain";
import { heldInsigniaFor } from "@bbs/jobs";
import { MASKED_ROUTE_HOP, type SectorView } from "@bbs/contracts";
import type { PlayerRow } from "./players.js";
import { clearPendingCombat, maybeEncounter, type CustomsContext, type NpcEncounterReport } from "./npc.js";
import { destroyShipAndEjectPod, noShipMessage } from "./destruction.js";
import { applyEntryTriggers, type EntryTriggerReport } from "./ordnance.js";
import { applyLimpetLatch, trackLimpetCarrier } from "./limpets.js";
import { reportSectorArrival } from "./sectorIntel.js";
import { autoLaunch, breakCloak } from "./items.js";
import { getNpcTables, getProgressionConfig, getRolesConfig, getShipCatalog, getTurnCosts, getXpMultiplier } from "./config.js";
import { dispatchEventAction } from "./events.js";
import { normalizeTech } from "./ship.js";
import { spendTurns, turnStateFor } from "./turns.js";
import { applyXpGain, recordXpDaily } from "../util/xp.js";
import { notifyPresenceDirty } from "../live.js";
import { recordChartArrival, recordChartSightings, type ChartSightingAt } from "./chart.js";

/** Nav-rule violations, mapped to transport codes by the router. */
export class NavError extends Error {
  constructor(
    public readonly code:
      | "NOT_IN_GALAXY"
      | "STALE_LOCATION"
      | "NO_ACTIVE_SHIP"
      | "NO_SUCH_SECTOR"
      | "NOT_ADJACENT"
      | "NO_SUCH_WORMHOLE"
      | "WRONG_SECTOR"
      | "NO_DRIVE"
      | "NOT_VISITED"
      | "NO_ROUTE"
      | "ALREADY_THERE",
    message: string
  ) {
    super(message);
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

async function lockPlayer(tx: Tx, playerId: string): Promise<PlayerRow> {
  const [row] = await tx.select().from(players).where(eq(players.id, playerId)).for("update");
  if (!row) throw new NavError("NOT_IN_GALAXY", "Player not found");
  return row;
}

/** Fresh read of the (already locked) player row — the truth to return. */
async function selectPlayer(tx: Tx, playerId: string): Promise<PlayerRow> {
  return (await tx.select().from(players).where(eq(players.id, playerId)))[0]!;
}

/** Every relocation needs a hull under the player (pod-choice limbo has none). */
async function requireActiveShip(tx: Tx, player: PlayerRow): Promise<void> {
  const [ship] = await tx
    .select({ id: ships.id })
    .from(ships)
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
    .limit(1);
  if (!ship) throw new NavError("NO_ACTIVE_SHIP", noShipMessage(player));
}

/**
 * Record the visit; on FIRST visit award exploration XP (v1: 10 +25 port
 * +50 planet +100 landmark, × galaxy xpMultiplier, floored) and bump the
 * sectorsExplored counter. Returns the fields to merge into the player update.
 */
async function recordVisit(
  tx: Tx,
  player: PlayerRow,
  sectorNumber: number,
  now: Date,
  awardXp: boolean
): Promise<{ firstVisit: boolean; xpAwarded: number; fields: Partial<typeof players.$inferInsert> }> {
  const inserted = await tx
    .insert(sectorVisits)
    .values({ playerId: player.id, sectorNumber, firstVisitedAt: now, lastVisitedAt: now })
    .onConflictDoNothing({ target: [sectorVisits.playerId, sectorVisits.sectorNumber] })
    .returning({ playerId: sectorVisits.playerId });
  if (!inserted[0]) {
    await tx
      .update(sectorVisits)
      .set({ lastVisitedAt: now, visitCount: sql`${sectorVisits.visitCount} + 1` })
      .where(and(eq(sectorVisits.playerId, player.id), eq(sectorVisits.sectorNumber, sectorNumber)));
    return { firstVisit: false, xpAwarded: 0, fields: {} };
  }
  if (!awardXp) return { firstVisit: true, xpAwarded: 0, fields: {} };

  const xpMultiplier = await getXpMultiplier(tx as never, player.galaxyId);
  const inSector = and(eq(ports.galaxyId, player.galaxyId), eq(ports.sectorNumber, sectorNumber));
  const [port] = await tx.select({ id: ports.id }).from(ports).where(inSector).limit(1);
  const [planet] = await tx
    .select({ id: planets.id })
    .from(planets)
    .where(and(eq(planets.galaxyId, player.galaxyId), eq(planets.sectorNumber, sectorNumber)))
    .limit(1);
  const [landmark] = await tx
    .select({ id: landmarks.id })
    .from(landmarks)
    .where(and(eq(landmarks.galaxyId, player.galaxyId), eq(landmarks.sectorNumber, sectorNumber)))
    .limit(1);

  // Progression §3: one award path — base × source weight × season multiplier.
  const progression = await getProgressionConfig(tx as never, player.galaxyId);
  const gain = applyXpGain(
    player,
    explorationXp({ hasPort: !!port, hasPlanet: !!planet, hasLandmark: !!landmark }, 1),
    "exploration",
    progression,
    xpMultiplier,
    now
  );
  await recordXpDaily(tx as never, {
    galaxyId: player.galaxyId,
    playerId: player.id,
    source: "exploration",
    gained: gain.gained,
  });
  const stats = { ...(player.stats as Record<string, number>) };
  stats.sectorsExplored = (stats.sectorsExplored ?? 0) + 1;
  return { firstVisit: true, xpAwarded: gain.gained, fields: { xp: gain.xp, level: gain.level, stats } };
}

/**
 * Presence delta (meta-social §2): a CONNECTED player changing sectors
 * dirties both sectors. Identity-free ping; pg_notify inside the tx
 * delivers on commit. No session row = no ping (offline moves are silent).
 *
 * Security review A12 (2026-08-04): a CLOAKED mover is silent too. The delta
 * carries no identity, but a ping whose sector shows no corresponding presence
 * change is exactly the tell that a cloaked ship just arrived — free, from a
 * subscription, for anyone below the StarNav-4 gate the cloak reveal is
 * supposed to sell. Presence is refetched by the client anyway, and
 * live.presence applies the real visibility rules there.
 */
async function notifyPresenceMove(
  tx: { select: any; execute(query: unknown): Promise<unknown> },
  playerId: string,
  galaxyId: string,
  fromSector: number,
  toSector: number
): Promise<void> {
  const [session] = await tx
    .select({ playerId: presenceSessions.playerId, cloakedUntil: players.cloakedUntil })
    .from(presenceSessions)
    .innerJoin(players, eq(players.id, presenceSessions.playerId))
    .where(eq(presenceSessions.playerId, playerId))
    .limit(1);
  if (!session) return;
  if (session.cloakedUntil && session.cloakedUntil > new Date()) return;
  await notifyPresenceDirty(tx, { galaxyId, sectorNumber: fromSector });
  await notifyPresenceDirty(tx, { galaxyId, sectorNumber: toSector });
}

export interface HazardDamageReport {
  effects: Array<{ sectorNumber: number; hazardType: string; effect: string; damage: number }>;
  totalDamage: number;
  hullDamage: number;
  shipDestroyed: boolean;
}

/**
 * Environmental hazard damage (v1 applySectorHazards, #1157) — call INSIDE
 * movePlayer/warpTo after the location write, BEFORE ordnance entry triggers
 * (v1 moveV1 order). The ARRIVAL sector (player.sectorNumber) rolls each
 * hazard's full trigger chance; `transitSectors` (warp hops passed THROUGH)
 * roll at the reduced config.warpTransitChanceMultiplier chance and are
 * reported only when they hit. Wormhole transit is exempt (wormholes bypass
 * everything); tesseract arrivals are not. Damage lands shields-first and
 * overflow spills to hull ×1.5 (hull spec §3.3); hull 0 destroys the ship
 * and runs the escape pod flow. Fighters and torps are untouched.
 *
 * Exported for the OTHER forced-jump arrival paths (§16 ruling): unstable
 * wormhole scatters (below) and landmark jump gates (navExtras) roll the
 * same full-chance arrival roll as moves.
 */
export async function applyHazardDamage(
  tx: Tx,
  input: {
    player: PlayerRow;
    config: HazardDamageConfig;
    rng: () => number;
    transitSectors?: number[];
    /**
     * false = roll ONLY the pass-through hops. warpTo uses it for the hops
     * before a tentative interrupt stop, whose own arrival roll waits until
     * the forced contact proves the stop real (#275 follow-up).
     */
    arrival?: boolean;
    now?: Date;
  }
): Promise<HazardDamageReport | null> {
  const { player, config, rng } = input;
  const rollArrival = input.arrival ?? true;
  const transitSectors = (input.transitSectors ?? []).filter((n) => n !== player.sectorNumber);
  const touched = rollArrival ? [...transitSectors, player.sectorNumber] : transitSectors;
  if (touched.length === 0) return null;
  const hazardRows = await tx
    .select({ sectorNumber: hazards.sectorNumber, hazardType: hazards.hazardType })
    .from(hazards)
    .where(and(eq(hazards.galaxyId, player.galaxyId), inArray(hazards.sectorNumber, touched)));
  if (hazardRows.length === 0) return null;

  const bySector = new Map<number, string[]>();
  for (const h of hazardRows) bySector.set(h.sectorNumber, [...(bySector.get(h.sectorNumber) ?? []), h.hazardType]);

  const effects: HazardDamageReport["effects"] = [];
  for (const sectorNumber of transitSectors) {
    const types = bySector.get(sectorNumber);
    if (!types) continue;
    // Pass-through: reduced chance, damage unchanged; only hits are reported.
    for (const roll of rollHazardDamage(config, types, rng, config.warpTransitChanceMultiplier)) {
      if (roll.damage > 0) effects.push({ sectorNumber, ...roll });
    }
  }
  const arrivalTypes = rollArrival ? (bySector.get(player.sectorNumber) ?? []) : [];
  for (const roll of rollHazardDamage(config, arrivalTypes, rng)) {
    effects.push({ sectorNumber: player.sectorNumber, ...roll });
  }
  if (effects.length === 0) return null;
  const totalDamage = effects.reduce((sum, e) => sum + e.damage, 0);
  if (totalDamage === 0) return { effects, totalDamage: 0, hullDamage: 0, shipDestroyed: false };

  const [ship] = await tx
    .select()
    .from(ships)
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
    .for("update");
  if (!ship) return { effects, totalDamage, hullDamage: 0, shipDestroyed: false };

  // Hull spec §3.3: shields first, overflow spills ×1.5; hull 0 destroys.
  const applied = applyDamageWithHullSpill({ shields: ship.shields, hull: ship.hull }, totalDamage);
  if (applied.destroyed) {
    await destroyShipAndEjectPod(tx, { player, shipId: ship.id, cause: "hazard" });
  } else {
    await tx.update(ships).set({ shields: applied.shields, hull: applied.hull }).where(eq(ships.id, ship.id));
  }
  await tx.insert(outboxEvents).values({
    galaxyId: player.galaxyId,
    playerId: player.id,
    eventType: "HazardDamage",
    payload: {
      sectorNumber: player.sectorNumber,
      effects,
      totalDamage,
      hullDamage: applied.hullLoss,
      shipDestroyed: applied.destroyed,
    },
  });
  return { effects, totalDamage, hullDamage: applied.hullLoss, shipDestroyed: applied.destroyed };
}

export async function movePlayer(
  db: Db,
  input: {
    playerId: string;
    fromSector: number;
    toSector: number;
    hazard?: { config: HazardDamageConfig; rng: () => number };
    ordnance?: { catalog: OrdnanceCatalog; rng: () => number };
    limpets?: { config: LimpetConfig };
    npc?: { tables: NpcTablesConfig; shipCatalog: ShipCatalog; rng: () => number; customs?: CustomsContext };
    turnCost?: number;
    now?: Date;
  }
): Promise<{
  player: PlayerRow;
  firstVisit: boolean;
  xpAwarded: number;
  hazardDamage: HazardDamageReport | null;
  encounter: EntryTriggerReport | null;
  npcEncounter: NpcEncounterReport | null;
}> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    if (player.leftAt) throw new NavError("NOT_IN_GALAXY", "You are not in an active season");
    if (player.sectorNumber !== input.fromSector) {
      throw new NavError("STALE_LOCATION", `Your ship is not in that sector — refresh and try again (ship at ${player.sectorNumber}, move claimed from ${input.fromSector}; player ${player.id} galaxy ${player.galaxyId})`);
    }

    await requireActiveShip(tx, player);

    const [dest] = await tx
      .select({ number: sectors.number })
      .from(sectors)
      .where(and(eq(sectors.galaxyId, player.galaxyId), eq(sectors.number, input.toSector)))
      .limit(1);
    if (!dest) throw new NavError("NO_SUCH_SECTOR", "That sector does not exist");

    const [link] = await tx
      .select({ toSector: sectorLinks.toSector })
      .from(sectorLinks)
      .where(
        and(
          eq(sectorLinks.galaxyId, player.galaxyId),
          eq(sectorLinks.fromSector, input.fromSector),
          eq(sectorLinks.toSector, input.toSector)
        )
      )
      .limit(1);
    if (!link) throw new NavError("NOT_ADJACENT", "That sector is not adjacent");

    const turnFields = await spendTurns(tx, player, input.turnCost ?? MOVE_TURN_COST, now);
    await breakCloak(tx, player.id); // any action drops the cloak (v1 #815)
    // Moving launches off a planet (v1 #1006/#1007).
    await autoLaunch(tx, player.id);
    const visit = await recordVisit(tx, player, input.toSector, now, true);
    // EXPLORATION means new sectors, not distance walked. This used to fire on
    // every move, above recordVisit, so it could not know whether the sector
    // was new — which made the Wayfarer goal (600 for Gold: 30,000 cr, 1,000
    // XP and a title) and the elite Void Cartographer mission (200: 35,000 cr,
    // 1,800 XP, 2 items) farmable by pacing between two adjacent sectors you
    // had already charted. `stats.sectorsExplored` was always gated on
    // firstVisit; the goal counter simply was not reading the same signal.
    if (visit.firstVisit) {
      await dispatchEventAction(tx, player, "sector_visit", { location: input.toSector }, now);
    }

    // distanceTraveled counts EVERY hop — revisits included — unlike
    // sectorsExplored's firstVisit gate above. Start from visit.fields'
    // stats when the first-visit path already built them.
    const moveStats = { ...((visit.fields.stats ?? player.stats) as Record<string, number>) };
    moveStats.distanceTraveled = (moveStats.distanceTraveled ?? 0) + 1;
    const [updated] = await tx
      .update(players)
      .set({ sectorNumber: input.toSector, ...turnFields, ...visit.fields, stats: moveStats })
      .where(eq(players.id, player.id))
      .returning();

    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "PlayerMoved",
      payload: { fromSector: input.fromSector, toSector: input.toSector, firstVisit: visit.firstVisit },
    });

    // Environmental hazards bite first on arrival (v1 moveV1 order, #1157).
    const hazardDamage = input.hazard
      ? await applyHazardDamage(tx, { player: updated!, config: input.hazard.config, rng: input.hazard.rng })
      : null;
    // Hull spec §5: destruction ends the arrival sequence — the pod already
    // moved the player, so this sector's mines/encounters never see them.
    const destroyed = hazardDamage?.shipDestroyed ?? false;
    // Entry hooks (conflict spec §4): mines (the only entry ordnance).
    const encounter =
      input.ordnance && !destroyed
        ? await applyEntryTriggers(tx, { player: updated!, catalog: input.ordnance.catalog, rng: input.ordnance.rng, now })
        : null;
    // Limpets AFTER mines (surviving the minefield then getting tagged is the
    // intended drama): carried trackers report the new sector, waiting ones
    // latch. Cloak state is the DEPARTURE state — breakCloak already ran. A
    // destroyed arrival latches nothing: the hull (and any trackers riding
    // it) is gone and the pod placed the player elsewhere.
    if (input.limpets && !destroyed && !encounter?.shipDestroyed) {
      await trackLimpetCarrier(tx, { playerId: player.id, sectorNumber: input.toSector, now });
      await applyLimpetLatch(tx, {
        player: updated!,
        wasCloaked: isCloaked(player.cloakedUntil, now),
        config: input.limpets.config,
        now,
      });
    }
    // Sector intel (#373/#374/#414): the sighting + buoy/informant alerts.
    // Same arrival gate as limpets — a destroyed arrival was never here.
    if (!destroyed && !encounter?.shipDestroyed) {
      await reportSectorArrival(tx, { player: updated!, sectorNumber: input.toSector, wasCloaked: isCloaked(player.cloakedUntil, now), now });
    }
    // Encounter roll (spec §6) — after ordnance, mirroring v1's entry order.
    const npcEncounter =
      input.npc && !destroyed && !encounter?.shipDestroyed
        ? await maybeEncounter(tx, {
            player: updated!,
            tables: input.npc.tables,
            shipCatalog: input.npc.shipCatalog,
            rng: input.npc.rng,
            now,
            ...(input.npc.customs ? { customs: input.npc.customs } : {}),
          })
        : null;

    // STARNAV chart (spec §3.2): the arrival is a sighting of the sector the
    // view is about to show — best-effort, never fails the move.
    await recordChartArrival(tx, { playerId: player.id, galaxyId: player.galaxyId, sectorNumber: input.toSector, now, source: "movePlayer" });

    await notifyPresenceMove(tx, player.id, player.galaxyId, input.fromSector, input.toSector);
    // Return the truth: destruction (turns 0, pod placement), an ambush win
    // (loot/XP) and a customs scan (fine/seizure) all rewrite the row after
    // `updated` was read.
    const finalPlayer = await selectPlayer(tx, player.id);
    return { player: finalPlayer, firstVisit: visit.firstVisit, xpAwarded: visit.xpAwarded, hazardDamage, encounter, npcEncounter };
  });
}

export async function wormholeTransit(
  db: Db,
  input: {
    playerId: string;
    wormholeId: string;
    rng: () => number;
    /** §16: SCATTERED exits are forced jumps and roll arrival hazards; stable transits stay exempt. */
    hazard?: { config: HazardDamageConfig; rng: () => number };
    limpets?: { config: LimpetConfig };
    turnCost?: number;
    now?: Date;
  }
): Promise<{ player: PlayerRow; scattered: boolean; hazardDamage: HazardDamageReport | null }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    if (player.leftAt) throw new NavError("NOT_IN_GALAXY", "You are not in an active season");

    const [wh] = await tx
      .select()
      .from(wormholes)
      .where(and(eq(wormholes.id, input.wormholeId), eq(wormholes.galaxyId, player.galaxyId)))
      .limit(1);
    if (!wh) throw new NavError("NO_SUCH_WORMHOLE", "No such wormhole");
    await requireActiveShip(tx, player);

    const [galaxy] = await tx
      .select({ sectorCount: galaxies.sectorCount })
      .from(galaxies)
      .where(eq(galaxies.id, player.galaxyId));
    const exit = resolveWormholeExit(
      { fromSector: wh.fromSector, toSector: wh.toSector, bidirectional: wh.bidirectional, stable: wh.stable },
      player.sectorNumber,
      input.rng,
      galaxy?.sectorCount ?? 1
    );
    if (exit.kind === "invalid") throw new NavError("WRONG_SECTOR", exit.reason);

    // A scattered exit must land on a real sector; sparse numbering falls back
    // to the stable endpoint rather than stranding the player nowhere.
    let target = exit.sector;
    const [destination] = await tx
      .select({ number: sectors.number })
      .from(sectors)
      .where(and(eq(sectors.galaxyId, player.galaxyId), eq(sectors.number, target)))
      .limit(1);
    if (!destination) {
      if (!exit.scattered) throw new NavError("NO_SUCH_SECTOR", "Wormhole exit does not exist");
      target = player.sectorNumber === wh.fromSector ? wh.toSector : wh.fromSector;
    }

    const turnFields = await spendTurns(tx, player, input.turnCost ?? WORMHOLE_TURN_COST, now);
    await breakCloak(tx, player.id);
    // Leaving the sector launches off any planet, same as movePlayer/warpTo —
    // a landed flag carried through the transit hid the arrival and kept
    // landing protection in a sector with no planet under the ship.
    await autoLaunch(tx, player.id);
    // STABLE transit takes no hazard damage — wormholes bypass everything
    // (guide). A SCATTERED exit is a forced jump and rolls below (§16).
    // v1 records the visit but does NOT award exploration XP on wormhole transit.
    const visit = await recordVisit(tx, player, target, now, false);

    const [updated] = await tx
      .update(players)
      .set({ sectorNumber: target, ...turnFields, ...visit.fields })
      .where(eq(players.id, player.id))
      .returning();

    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "PlayerMoved",
      payload: { fromSector: player.sectorNumber, toSector: target, wormholeId: wh.id, scattered: exit.scattered },
    });

    // §16 ruling: forced-jump arrivals roll the same full-chance hazard
    // arrival roll as moves — the scatter is uncontrolled, the arrival is not
    // a smooth wormhole exit.
    const hazardDamage =
      input.hazard && exit.scattered
        ? await applyHazardDamage(tx, { player: updated!, config: input.hazard.config, rng: input.hazard.rng })
        : null;
    const destroyed = hazardDamage?.shipDestroyed ?? false;

    // Wormholes bypass mines — but arrival is arrival: limpets track carriers
    // and latch onto entrants here too. A destroyed arrival latches nothing
    // (hull spec §5 — the pod already placed the player elsewhere).
    if (input.limpets && !destroyed) {
      await trackLimpetCarrier(tx, { playerId: player.id, sectorNumber: target, now });
      await applyLimpetLatch(tx, {
        player: updated!,
        wasCloaked: isCloaked(player.cloakedUntil, now),
        config: input.limpets.config,
        now,
      });
    }
    if (!destroyed) {
      await reportSectorArrival(tx, { player: updated!, sectorNumber: target, wasCloaked: isCloaked(player.cloakedUntil, now), now });
    }

    // STARNAV chart (spec §3.2): the exit sector is a sighting — best-effort.
    await recordChartArrival(tx, { playerId: player.id, galaxyId: player.galaxyId, sectorNumber: target, now, source: "wormholeTransit" });

    await notifyPresenceMove(tx, player.id, player.galaxyId, player.sectorNumber, target);
    // Destruction reshaped the row (turns 0, pod placement) — return the truth.
    const finalPlayer = destroyed ? await selectPlayer(tx, player.id) : updated!;
    return { player: finalPlayer, scattered: exit.scattered, hazardDamage };
  });
}

export interface ScanSensors {
  level: number;
  detectionLevel: number;
  deployablesVisible: boolean;
  hint: string | null;
}

/**
 * Active radius sweep (turn-costed). Group A redesign (2026-07-14): the swept
 * area now INCLUDES the origin sector (distance 0), and each sector reports
 * deployables as kind + quantity — OWNERSHIP HIDDEN — when the scanning
 * ship's StarNav meets the catalog's detection level. Below it, sectors and
 * hazards come back as before and a hint points at better sensors. Planted
 * limpets never appear on any scan (own table, deliberately unqueried).
 */
export async function scanSectors(
  db: Db,
  input: { playerId: string; radius: number; catalog: OrdnanceCatalog; now?: Date }
): Promise<{
  player: PlayerRow;
  sensors: ScanSensors;
  sectors: Array<{
    number: number;
    distance: number;
    region: string;
    playerName: string | null;
    portCount: number;
    planetCount: number;
    landmarkCount: number;
    playerCount: number;
    npcCount: number;
    hazardTypes: string[];
    deployables: Array<{ kind: string; quantity: number }> | null;
  }>;
}> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    if (player.leftAt) throw new NavError("NOT_IN_GALAXY", "You are not in an active season");

    // radius × turn_costs.scanPerRadius (progression §5 — v1: 1 per ring).
    const cost = scanTurnCost(input.radius, (await getTurnCosts(tx as never, player.galaxyId)).costs.scanPerRadius);
    const turnFields = await spendTurns(tx, player, cost, now);
    const [updated] = await tx.update(players).set(turnFields).where(eq(players.id, player.id)).returning();

    // Sensor gate: deployables detection needs StarNav ≥ the config knob.
    const [viewerShip] = await tx
      .select({ upgrades: ships.upgrades, classKey: ships.classKey })
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .limit(1);
    const starNav = normalizeTech(viewerShip?.upgrades).starNav;
    const level = starNav.installed ? starNav.level : 0;
    // Cloak vision, same domain rule the sector view and StarNav use — the
    // classKey is selected above purely so the sensor_edge hull line counts.
    const scanShipCatalog = await getShipCatalog(tx as never, player.galaxyId);
    const seesCloakedOnSweep = seesThroughCloaks(
      starNav.level,
      scanShipCatalog.classes.find((c) => c.key === viewerShip?.classKey)
    );
    const detectionLevel = deployableDetectionLevel(input.catalog);
    const deployablesVisible = level >= detectionLevel;
    const sensors: ScanSensors = {
      level,
      detectionLevel,
      deployablesVisible,
      hint: deployablesVisible
        ? null
        : `Deployed ordnance eludes your sensors — StarNav level ${detectionLevel}+ can resolve it.`,
    };

    // BFS out to `radius` over directed links (v1: undirected ∪ oneWayOut).
    const distance = new Map<number, number>([[player.sectorNumber, 0]]);
    let frontier = [player.sectorNumber];
    for (let d = 1; d <= input.radius && frontier.length > 0; d++) {
      const links = await tx
        .select({ toSector: sectorLinks.toSector })
        .from(sectorLinks)
        .where(and(eq(sectorLinks.galaxyId, player.galaxyId), inArray(sectorLinks.fromSector, frontier)));
      frontier = [...new Set(links.map((l) => l.toSector))].filter((n) => !distance.has(n));
      for (const n of frontier) distance.set(n, d);
    }
    // The swept area includes the origin (deployables scans start at home).
    const found = [...distance.keys()];

    const galaxyScoped = <T extends { galaxyId: unknown; sectorNumber: unknown }>(t: T) =>
      and(eq(t.galaxyId as never, player.galaxyId), inArray(t.sectorNumber as never, found));

    const [sectorRows, portRows, planetRows, landmarkRows, playerRows, npcRows, hazardRows, deployableRows] = await Promise.all([
      // territory / grid are NOT on the scan response (unchanged shape) — they
      // feed the chart row only, the same static facts the passive sweep gives.
      tx.select({ number: sectors.number, region: sectors.region, playerName: sectors.playerName, territory: sectors.territory, gridX: sectors.gridX, gridY: sectors.gridY }).from(sectors)
        .where(and(eq(sectors.galaxyId, player.galaxyId), inArray(sectors.number, found))),
      tx.select({ sectorNumber: ports.sectorNumber, n: sql<number>`count(*)::int` }).from(ports)
        .where(galaxyScoped(ports)).groupBy(ports.sectorNumber),
      tx.select({ sectorNumber: planets.sectorNumber, n: sql<number>`count(*)::int` }).from(planets)
        .where(galaxyScoped(planets)).groupBy(planets.sectorNumber),
      tx.select({ sectorNumber: landmarks.sectorNumber, n: sql<number>`count(*)::int` }).from(landmarks)
        .where(galaxyScoped(landmarks)).groupBy(landmarks.sectorNumber),
      // Visible contacts only — see the note on the StarNav query. Counting
      // bare enrollments made sector 0 report a crowd the Nav tab would not
      // list, and let a cloaked player raise a number that is supposed to
      // hide them.
      tx
        .select({ sectorNumber: players.sectorNumber, n: sql<number>`count(*)::int` })
        .from(players)
        .innerJoin(ships, and(eq(ships.playerId, players.id), eq(ships.active, true)))
        .where(
          and(
            eq(players.galaxyId, player.galaxyId),
            inArray(players.sectorNumber, found),
            isNull(players.leftAt),
            ne(players.id, player.id),
            isNull(ships.landedOnPlanet),
            seesCloakedOnSweep ? undefined : or(isNull(players.cloakedUntil), dsqlLt(players.cloakedUntil))
          )
        )
        .groupBy(players.sectorNumber),
      tx.select({ sectorNumber: npcs.sectorNumber, n: sql<number>`count(*)::int` }).from(npcs)
        .where(and(eq(npcs.galaxyId, player.galaxyId), inArray(npcs.sectorNumber, found), eq(npcs.alive, true)))
        .groupBy(npcs.sectorNumber),
      tx.select({ sectorNumber: hazards.sectorNumber, hazardType: hazards.hazardType }).from(hazards)
        .where(galaxyScoped(hazards)),
      deployablesVisible
        ? tx
            .select({
              sectorNumber: deployables.sectorNumber,
              kind: deployables.kind,
              quantity: sql<number>`sum(${deployables.quantity})::int`,
            })
            .from(deployables)
            .where(galaxyScoped(deployables))
            .groupBy(deployables.sectorNumber, deployables.kind)
        : Promise.resolve([] as Array<{ sectorNumber: number; kind: string; quantity: number }>),
    ]);

    const byNumber = <T extends { sectorNumber: number; n: number }>(rows: T[]) =>
      new Map(rows.map((r) => [r.sectorNumber, r.n]));
    const portsBy = byNumber(portRows);
    const planetsBy = byNumber(planetRows);
    const landmarksBy = byNumber(landmarkRows);
    const playersBy = byNumber(playerRows);
    const npcsBy = byNumber(npcRows);
    const hazardsBy = new Map<number, string[]>();
    for (const h of hazardRows) hazardsBy.set(h.sectorNumber, [...(hazardsBy.get(h.sectorNumber) ?? []), h.hazardType]);
    const deployablesBy = new Map<number, Array<{ kind: string; quantity: number }>>();
    for (const d of deployableRows) {
      deployablesBy.set(d.sectorNumber, [...(deployablesBy.get(d.sectorNumber) ?? []), { kind: d.kind, quantity: d.quantity }]);
    }

    const results = sectorRows
      .map((s) => ({
        number: s.number,
        distance: distance.get(s.number)!,
        region: s.region,
        /** Player-bestowed sector name — named sectors read on scans too. */
        playerName: s.playerName,
        portCount: portsBy.get(s.number) ?? 0,
        planetCount: planetsBy.get(s.number) ?? 0,
        landmarkCount: landmarksBy.get(s.number) ?? 0,
        // The scanner doesn't count themselves at the origin.
        playerCount: Math.max(0, (playersBy.get(s.number) ?? 0) - (s.number === player.sectorNumber ? 1 : 0)),
        npcCount: npcsBy.get(s.number) ?? 0,
        hazardTypes: hazardsBy.get(s.number) ?? [],
        deployables: deployablesVisible ? (deployablesBy.get(s.number) ?? []).sort((a, b) => a.kind.localeCompare(b.kind)) : null,
      }))
      .sort((a, b) => a.distance - b.distance || a.number - b.number);

    // STARNAV chart (spec §3.2): the scan persists as `scan` rows — hazards +
    // deployables kind/qty only (owner never stored), inside this transaction,
    // best-effort. The response above is untouched.
    const staticBy = new Map(sectorRows.map((s) => [s.number, s]));
    const seenAt = now.toISOString();
    await recordChartSightings(
      tx,
      player.id,
      results.map((r): ChartSightingAt => {
        const st = staticBy.get(r.number);
        return {
          sectorNumber: r.number,
          detail: "scan",
          seenAt,
          region: r.region,
          territory: st?.territory ?? null,
          gridX: st?.gridX ?? null,
          gridY: st?.gridY ?? null,
          poi: { ports: r.portCount, tradingPosts: null, planets: r.planetCount, landmarks: r.landmarkCount },
          live: { players: r.playerCount, npcs: r.npcCount, hostileNpcs: null, seenAt },
          hazards: r.hazardTypes,
          ...(r.deployables ? { deployables: r.deployables } : {}),
        };
      }),
      "scanSectors",
      // An active scan counts each sector's planets/ports: enemy control as seen.
      { control: { galaxyId: player.galaxyId, corpId: player.corpId } }
    );

    return { player: updated!, sensors, sectors: results };
  });
}

/** The consolidated sector view (v1 getScreenData). Read-only, no turn cost. */
export async function getSectorView(db: Db, player: PlayerRow): Promise<SectorView> {
  // Viewer's StarNav level decides whether cloaked ships resolve (v1 level 4+;
  // the patrol line's sensor_edge signature ability counts as +1).
  const [viewerShip] = await db
    .select({ upgrades: ships.upgrades, classKey: ships.classKey, landedOnPlanet: ships.landedOnPlanet })
    .from(ships)
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
    .limit(1);
  const viewerCatalog = await getShipCatalog(db, player.galaxyId);
  const seesCloaked = seesThroughCloaks(
    normalizeTech(viewerShip?.upgrades).starNav.level ?? 0,
    viewerCatalog.classes.find((c) => c.key === viewerShip?.classKey)
  );
  const { galaxyId, sectorNumber: number } = player;
  const [[sector], portRows, planetRows, stationRows, landmarkRows, wormholeRows, hazardRows, linkRows, playerRows, npcRows] =
    await Promise.all([
      db.select().from(sectors).where(and(eq(sectors.galaxyId, galaxyId), eq(sectors.number, number))).limit(1),
      db.select().from(ports).where(and(eq(ports.galaxyId, galaxyId), eq(ports.sectorNumber, number))),
      db.select().from(planets).where(and(eq(planets.galaxyId, galaxyId), eq(planets.sectorNumber, number))),
      db.select().from(stations).where(and(eq(stations.galaxyId, galaxyId), eq(stations.sectorNumber, number))),
      db.select().from(landmarks).where(and(eq(landmarks.galaxyId, galaxyId), eq(landmarks.sectorNumber, number))),
      db.select().from(wormholes).where(
        and(
          eq(wormholes.galaxyId, galaxyId),
          or(eq(wormholes.fromSector, number), and(eq(wormholes.toSector, number), eq(wormholes.bidirectional, true)))
        )
      ),
      db.select().from(hazards).where(and(eq(hazards.galaxyId, galaxyId), eq(hazards.sectorNumber, number))),
      db.select({ toSector: sectorLinks.toSector }).from(sectorLinks)
        .where(and(eq(sectorLinks.galaxyId, galaxyId), eq(sectorLinks.fromSector, number))),
      db
        .select({ id: players.id, handle: players.handle })
        .from(players)
        .innerJoin(ships, and(eq(ships.playerId, players.id), eq(ships.active, true)))
        .where(
          and(
            eq(players.galaxyId, galaxyId),
            eq(players.sectorNumber, number),
            isNull(players.leftAt),
            ne(players.id, player.id),
            isNull(ships.landedOnPlanet), // landed ships hide from view (v1)
            seesCloaked
              ? undefined
              : or(isNull(players.cloakedUntil), dsqlLt(players.cloakedUntil))
          )
        ),
      db.select().from(npcs).where(and(eq(npcs.galaxyId, galaxyId), eq(npcs.sectorNumber, number), eq(npcs.alive, true))),
    ]);
  if (!sector) throw new NavError("NO_SUCH_SECTOR", "Current sector does not exist");

  const neighborNumbers = [...new Set(linkRows.map((l) => l.toSector))].sort((a, b) => a - b);
  // Season insignia: shipPrefix + epithet decorate the presence list — one
  // format (domain decorateHandle), one query for everyone here.
  const heldInsignia = await heldInsigniaFor(db, playerRows.map((p) => p.id));
  const [visitedRows, recentRows, [galaxyRow]] = await Promise.all([
    neighborNumbers.length
      ? db
          .select({ sectorNumber: sectorVisits.sectorNumber })
          .from(sectorVisits)
          .where(and(eq(sectorVisits.playerId, player.id), inArray(sectorVisits.sectorNumber, neighborNumbers)))
      : Promise.resolve([]),
    // v1 Recent Sectors: the viewer's 8 most recent visits, newest first.
    db
      .select({
        number: sectorVisits.sectorNumber,
        lastVisitedAt: sectorVisits.lastVisitedAt,
        visitCount: sectorVisits.visitCount,
        region: sectors.region,
        territory: sectors.territory,
      })
      .from(sectorVisits)
      .innerJoin(sectors, and(eq(sectors.galaxyId, galaxyId), eq(sectors.number, sectorVisits.sectorNumber)))
      .where(eq(sectorVisits.playerId, player.id))
      .orderBy(desc(sectorVisits.lastVisitedAt))
      .limit(8),
    db.select({ pvpEnabled: galaxies.pvpEnabled }).from(galaxies).where(eq(galaxies.id, galaxyId)),
  ]);
  const visited = new Set(visitedRows.map((v) => v.sectorNumber));

  // Player-built posts standing on planets here. Keyed off the planet rows we
  // already have, so this costs one query only when a sector holds planets —
  // the common case is zero. The owner handle is resolved for the visit card;
  // an unowned planet keeps its post standing, hence the left join.
  const planetIdsHere = planetRows.map((p) => p.id);
  const postRows = planetIdsHere.length
    ? await db
        .select({
          id: tradingPosts.id,
          planetId: tradingPosts.planetId,
          level: tradingPosts.level,
          stock: tradingPosts.stock,
          planetName: planets.name,
          ownerPlayerId: planets.ownerPlayerId,
          ownerHandle: players.handle,
        })
        .from(tradingPosts)
        .innerJoin(planets, eq(planets.id, tradingPosts.planetId))
        .leftJoin(players, eq(players.id, planets.ownerPlayerId))
        .where(inArray(tradingPosts.planetId, planetIdsHere))
    : [];

  const landedRow = viewerShip?.landedOnPlanet ? planetRows.find((p) => p.id === viewerShip.landedOnPlanet) : undefined;
  return {
    number: sector.number,
    viewerLandedOn: landedRow ? { planetId: landedRow.id, planetName: landedRow.name } : null,
    region: sector.region,
    territory: sector.territory,
    safeZone: sector.safeZone,
    /** Player-bestowed sector name (cartographers_mark) — the map flex. */
    playerName: sector.playerName,
    ports: portRows.map((p) => ({ id: p.id, name: p.name, archetype: p.archetype, destroyed: p.destroyed })),
    planets: planetRows.map((p) => ({ id: p.id, name: p.name, planetType: p.planetType, ownerPlayerId: p.ownerPlayerId })),
    tradingPosts: postRows.map((t) => ({
      id: t.id,
      planetId: t.planetId,
      planetName: t.planetName,
      level: t.level,
      ownerHandle: t.ownerHandle ?? null,
      mine: t.ownerPlayerId === player.id,
      hasStock: Object.values((t.stock ?? {}) as Record<string, number>).some((units) => units > 0),
    })),
    stations: stationRows.map((s) => ({ id: s.id, stationType: s.stationType, level: s.level })),
    landmarks: landmarkRows.map((l) => ({ id: l.id, name: l.name, landmarkType: l.landmarkType })),
    wormholes: wormholeRows.map((w) => ({
      id: w.id,
      name: w.name,
      exitSector: w.fromSector === number ? w.toSector : w.fromSector,
      stable: w.stable,
      bidirectional: w.bidirectional,
    })),
    hazards: hazardRows.map((h) => ({ hazardType: h.hazardType })),
    neighbors: neighborNumbers.map((n) => ({ number: n, visited: visited.has(n) })),
    players: playerRows.map((p) => ({
      id: p.id,
      handle: p.handle,
      epithet: heldInsignia.get(p.id)?.epithet ?? null,
      decoratedHandle: decorateHandle(p.handle, heldInsignia.get(p.id)),
    })),
    // Class + rolled stats (v2.0.3): the row stores stats jsonb but no class —
    // resolve classKey from the npc_tables tier template (named NPCs included:
    // they carry a real tier). Missing template/stat keys degrade to ""/0.
    npcs: await (async () => {
      const tables = npcRows.length ? await getNpcTables(db, galaxyId) : null;
      return npcRows.map((n) => {
        const template = tables?.types[n.npcType]?.tiers.find((t) => t.tier === n.tier);
        const stats = (n.stats ?? {}) as Record<string, number>;
        return {
          id: n.id,
          name: n.name,
          npcType: n.npcType,
          tier: n.tier,
          classKey: template?.classKey ?? n.npcType.toLowerCase(),
          stats: {
            fighters: Number(stats.fighters ?? 0),
            shields: Number(stats.shields ?? 0),
            torps: Number(stats.torps ?? 0),
          },
        };
      });
    })(),
    recentVisits: recentRows.map((r) => ({
      number: r.number,
      lastVisitedAt: r.lastVisitedAt.toISOString(),
      visitCount: r.visitCount,
      region: r.region,
      territory: r.territory,
    })),
    pvpEnabled: galaxyRow?.pvpEnabled ?? false,
  };
}

// ---------------------------------------------------------------------------
// Warp / tesseract / StarNav (S1.3 warp leg — consumes ship-module drive tech)
// ---------------------------------------------------------------------------

/**
 * Search budget for the route BFS (security review A7, 2026-08-04).
 *
 * The generator's backbone is a random recursive tree over the sector set, so
 * a galaxy's diameter grows like ln(n): ~29 hops at 50 000 sectors, and the
 * extra links only shorten it. 64 hops is therefore comfortably above any
 * route the world can actually produce, while capping the number of SEQUENTIAL
 * round trips one call can cost. The node budget is the backstop for a
 * pathological graph (a world patch that strands a component): past it the
 * search gives up and the caller reports the destination unreachable.
 */
export const ROUTE_MAX_HOPS = 64;
export const ROUTE_MAX_NODES = 50_000;
/** `inArray` binds one parameter per element; Postgres tops out at 65535. */
const ROUTE_FRONTIER_CHUNK = 5_000;

/** BFS shortest route over directed links; hop list EXCLUDING origin, null if unreachable. */
async function findRoute(
  tx: Tx | Db,
  galaxyId: string,
  from: number,
  to: number,
  maxDepth = ROUTE_MAX_HOPS
): Promise<number[] | null> {
  if (from === to) return [];
  const parent = new Map<number, number>();
  const seen = new Set([from]);
  let frontier = [from];
  for (let depth = 0; depth < maxDepth && frontier.length > 0; depth++) {
    if (seen.size > ROUTE_MAX_NODES) return null;
    const links: Array<{ from: number; to: number }> = [];
    for (let i = 0; i < frontier.length; i += ROUTE_FRONTIER_CHUNK) {
      links.push(
        ...(await tx
          .select({ from: sectorLinks.fromSector, to: sectorLinks.toSector })
          .from(sectorLinks)
          .where(
            and(eq(sectorLinks.galaxyId, galaxyId), inArray(sectorLinks.fromSector, frontier.slice(i, i + ROUTE_FRONTIER_CHUNK)))
          ))
      );
    }
    const next: number[] = [];
    for (const link of links) {
      if (seen.has(link.to)) continue;
      seen.add(link.to);
      parent.set(link.to, link.from);
      if (link.to === to) {
        const route = [to];
        let cursor = to;
        while (parent.has(cursor) && parent.get(cursor) !== from) {
          cursor = parent.get(cursor)!;
          route.unshift(cursor);
        }
        return route;
      }
      next.push(link.to);
    }
    frontier = next;
  }
  return null;
}

interface WarpContext {
  player: PlayerRow;
  tech: ReturnType<typeof normalizeTech>;
}

async function loadWarpContext(tx: Tx, playerId: string): Promise<WarpContext> {
  const player = await lockPlayer(tx, playerId);
  if (player.leftAt) throw new NavError("NOT_IN_GALAXY", "You are not in an active season");
  const [ship] = await tx
    .select()
    .from(ships)
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
    .limit(1);
  if (!ship) throw new NavError("NO_ACTIVE_SHIP", noShipMessage(player));
  return { player, tech: normalizeTech(ship.upgrades) };
}

/**
 * #584 — a corp-owned planet in the destination sector is a shared nav buoy
 * for every member. Sensor buoys stay tattletales; this reuses the planet
 * deed, not a second deployable kind.
 */
async function corpOwnsPlanetInSector(tx: Tx | Db, player: PlayerRow, toSector: number): Promise<boolean> {
  if (!player.corpId) return false;
  const [row] = await tx
    .select({ id: planets.id })
    .from(planets)
    .innerJoin(players, eq(players.id, planets.ownerPlayerId))
    .where(
      and(eq(planets.galaxyId, player.galaxyId), eq(planets.sectorNumber, toSector), eq(players.corpId, player.corpId))
    )
    .limit(1);
  return !!row;
}

/** Destination gates shared by warp + tesseract (v1: exists, not here, VISITED; #584 corp buoy). */
async function checkWarpDestination(tx: Tx | Db, player: PlayerRow, toSector: number): Promise<void> {
  if (toSector === player.sectorNumber) throw new NavError("ALREADY_THERE", "You are already in that sector");
  const [dest] = await tx
    .select({ number: sectors.number })
    .from(sectors)
    .where(and(eq(sectors.galaxyId, player.galaxyId), eq(sectors.number, toSector)))
    .limit(1);
  if (!dest) throw new NavError("NO_SUCH_SECTOR", "That sector does not exist");
  const [visited] = await tx
    .select({ sectorNumber: sectorVisits.sectorNumber })
    .from(sectorVisits)
    .where(and(eq(sectorVisits.playerId, player.id), eq(sectorVisits.sectorNumber, toSector)))
    .limit(1);
  const corpPlanetBuoy = !visited && (await corpOwnsPlanetInSector(tx, player, toSector));
  if (!canWarpToSector({ visited: !!visited, corpPlanetBuoy })) {
    throw new NavError("NOT_VISITED", "You can only warp to sectors you have visited");
  }
}

/**
 * Record every hop of a route; first visits earn exploration XP (#1060).
 * Returns the player-update fields. Batched: one visit insert + one grouped
 * POI query per table for the newly discovered sectors.
 */
async function recordRouteVisits(
  tx: Tx,
  player: PlayerRow,
  route: number[],
  now: Date
): Promise<{ xpAwarded: number; fields: Partial<typeof players.$inferInsert> }> {
  if (route.length === 0) return { xpAwarded: 0, fields: {} };
  const inserted = await tx
    .insert(sectorVisits)
    .values(route.map((sectorNumber) => ({ playerId: player.id, sectorNumber, firstVisitedAt: now, lastVisitedAt: now })))
    .onConflictDoNothing({ target: [sectorVisits.playerId, sectorVisits.sectorNumber] })
    .returning({ sectorNumber: sectorVisits.sectorNumber });
  await tx
    .update(sectorVisits)
    .set({ lastVisitedAt: now })
    .where(and(eq(sectorVisits.playerId, player.id), inArray(sectorVisits.sectorNumber, route)));

  const fresh = inserted.map((r) => r.sectorNumber);
  if (fresh.length === 0) return { xpAwarded: 0, fields: {} };
  // Same signal movePlayer feeds: every freshly charted hop advances
  // sector_visit objectives + goal ladders (Wayfarer, Survey Run, ...).
  // Revisits never count — that gate is what keeps the goals unfarmable.
  for (const n of fresh) {
    await dispatchEventAction(tx, player, "sector_visit", { location: n }, now);
  }

  const xpMultiplier = await getXpMultiplier(tx as never, player.galaxyId);
  const [portRows, planetRows, landmarkRows] = await Promise.all([
    tx.select({ sectorNumber: ports.sectorNumber }).from(ports)
      .where(and(eq(ports.galaxyId, player.galaxyId), inArray(ports.sectorNumber, fresh))),
    tx.select({ sectorNumber: planets.sectorNumber }).from(planets)
      .where(and(eq(planets.galaxyId, player.galaxyId), inArray(planets.sectorNumber, fresh))),
    tx.select({ sectorNumber: landmarks.sectorNumber }).from(landmarks)
      .where(and(eq(landmarks.galaxyId, player.galaxyId), inArray(landmarks.sectorNumber, fresh))),
  ]);
  const has = (rows: Array<{ sectorNumber: number }>, n: number) => rows.some((r) => r.sectorNumber === n);

  const progression = await getProgressionConfig(tx as never, player.galaxyId);
  let rawXp = 0;
  for (const n of fresh) {
    rawXp += explorationXp(
      { hasPort: has(portRows, n), hasPlanet: has(planetRows, n), hasLandmark: has(landmarkRows, n) },
      1
    );
  }
  const gain = applyXpGain(player, rawXp, "exploration", progression, xpMultiplier, now);
  await recordXpDaily(tx as never, {
    galaxyId: player.galaxyId,
    playerId: player.id,
    source: "exploration",
    gained: gain.gained,
  });
  const stats = { ...(player.stats as Record<string, number>) };
  stats.sectorsExplored = (stats.sectorsExplored ?? 0) + fresh.length;
  return { xpAwarded: gain.gained, fields: { xp: gain.xp, level: gain.level, stats } };
}

export async function warpTo(
  db: Db,
  input: {
    playerId: string;
    toSector: number;
    useTesseract?: boolean;
    hazard?: { config: HazardDamageConfig; rng: () => number };
    ordnance?: { catalog: OrdnanceCatalog; rng: () => number };
    limpets?: { config: LimpetConfig };
    npc?: { tables: NpcTablesConfig; shipCatalog: ShipCatalog; rng: () => number; customs?: CustomsContext };
    now?: Date;
  }
): Promise<{
  player: PlayerRow;
  route: number[];
  /** Original planned hop count (before any interruption truncate). */
  plannedHops: number;
  /** Hops actually flown (= route.length). */
  hopsCompleted: number;
  cost: number;
  refunded: number;
  interrupted: boolean;
  xpAwarded: number;
  hazardDamage: HazardDamageReport | null;
  encounter: EntryTriggerReport | null;
  npcEncounter: NpcEncounterReport | null;
}> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const { player, tech } = await loadWarpContext(tx, input.playerId);
    await checkWarpDestination(tx, player, input.toSector);

    let route: number[];
    let cost: number;
    if (input.useTesseract) {
      if (!tech.tesseract.installed) throw new NavError("NO_DRIVE", "No tesseract drive installed");
      route = [input.toSector];
      // Flat jump cost from THE catalog (turn_costs.tesseract, progression §5).
      cost = (await getTurnCosts(tx as never, player.galaxyId)).costs.tesseract;
    } else {
      if (!tech.warpDrive.installed) throw new NavError("NO_DRIVE", "No warp drive installed");
      const found = await findRoute(tx, player.galaxyId, player.sectorNumber, input.toSector);
      if (!found) throw new NavError("NO_ROUTE", "No route to that sector");
      route = found;
      // Explorer-branch role perk (meta-social spec §6): warp turns only —
      // tesseract's flat cost stays exempt (like warp_optimizer).
      const roles = await getRolesConfig(tx as never, player.galaxyId);
      cost = warpTurnCost(
        route.length,
        tech.warpDrive.level,
        !!tech.modules["warp_optimizer"],
        explorerWarpDiscount(roles, player.stats as Record<string, number>)
      );
    }

    // Warp interruption (spec §6 / v1 #908): per-hop roll, journey cap, refund.
    // Immunity skips the roll entirely (playtest bug #3). Hops that cannot
    // host a forced contact (safe zone, territory/region blocks, patrol-only
    // + writ/transponder) are skipped so we never truncate onto a ghost stop.
    // maybeEncounter still ignores density on forceSpawn; ghost recovery
    // below remains a last-resort safety net.
    let effectiveRoute = route;
    let interrupted = false;
    if (!input.useTesseract && input.npc && !isPvpImmune(player.pvpImmuneUntil, now)) {
      const [galaxyRow] = await tx.select({ config: galaxies.config }).from(galaxies).where(eq(galaxies.id, player.galaxyId));
      const baseRate = Number(
        ((galaxyRow?.config as { combat?: { npcEncounterRate?: number } })?.combat?.npcEncounterRate ??
          input.npc.tables.referenceEncounterRate)
      );
      const perHop = warpInterruptPerHopRate(input.npc.tables, baseRate, route.length);

      const hopNumbers = route.slice(0, -1);
      const hopRows =
        hopNumbers.length > 0
          ? await tx
              .select({
                number: sectors.number,
                region: sectors.region,
                territory: sectors.territory,
                safeZone: sectors.safeZone,
              })
              .from(sectors)
              .where(and(eq(sectors.galaxyId, player.galaxyId), inArray(sectors.number, hopNumbers)))
          : [];
      const hopByNumber = new Map(hopRows.map((r) => [r.number, r]));

      const [activeShip] = await tx
        .select({ upgrades: ships.upgrades, classKey: ships.classKey })
        .from(ships)
        .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
        .limit(1);
      const wavesPatrols =
        wavesThroughPatrols(input.npc.shipCatalog.classes.find((c) => c.key === activeShip?.classKey)) ||
        (!!normalizeTech(activeShip?.upgrades).modules.patrol_transponder &&
          factionSideOf(player.alignment) === "federation");
      const excludeTypes = wavesPatrols ? (["PATROL"] as const) : undefined;

      for (let i = 0; i < route.length - 1; i++) {
        if (input.npc.rng() >= perHop) continue;
        const hop = hopByNumber.get(route[i]!);
        if (!hop || hop.safeZone) continue;
        if (
          !canForceWarpInterruptEncounter(
            input.npc.tables,
            { region: hop.region as Region, territory: hop.territory },
            excludeTypes ? { excludeTypes } : {}
          )
        ) {
          continue;
        }
        effectiveRoute = route.slice(0, i + 1);
        interrupted = true;
        break;
      }
    }
    let destination = effectiveRoute[effectiveRoute.length - 1] ?? input.toSector;
    // The unflown share comes back ONLY once the stop proves real (below).
    const pendingRefund = interrupted ? Math.floor(cost * ((route.length - effectiveRoute.length) / route.length)) : 0;
    let refunded = 0;

    // Charge the FULL planned cost up front. A ghost stop (no contact) flies
    // on to the planned destination at exactly that cost; a confirmed stop
    // gets the unflown share back. Charging the truncated cost first and
    // topping up on recovery threw InsufficientTurnsError halfway through a
    // warp whose first leg had already been paid for.
    const turnFields = await spendTurns(tx, player, cost, now);
    await breakCloak(tx, player.id);
    await autoLaunch(tx, player.id);
    // Tesseract is an instant jump — no hop discovery; warp explores per hop.
    let visits = input.useTesseract
      ? await recordRouteVisits(tx, player, [input.toSector], now)
      : await recordRouteVisits(tx, player, effectiveRoute, now);

    // distanceTraveled: hops actually flown (an interruption shortens it);
    // a tesseract jump is one traversal. Same every-move semantics as
    // movePlayer — sectorsExplored keeps its fresh-sectors-only gate.
    let warpStats = { ...((visits.fields.stats ?? player.stats) as Record<string, number>) };
    warpStats.distanceTraveled = (warpStats.distanceTraveled ?? 0) + (input.useTesseract ? 1 : effectiveRoute.length);
    let [updated] = await tx
      .update(players)
      .set({ sectorNumber: destination, ...turnFields, ...visits.fields, stats: warpStats })
      .where(eq(players.id, player.id))
      .returning();

    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "PlayerWarped",
      payload: {
        fromSector: player.sectorNumber,
        toSector: input.toSector,
        hops: route.length,
        cost,
        tesseract: !!input.useTesseract,
      },
    });

    let hazardDamage: HazardDamageReport | null = null;
    let npcEncounter: NpcEncounterReport | null = null;
    let destroyedByHazard = false;

    if (interrupted && input.npc) {
      // The hops BEFORE the tentative stop are pass-throughs either way.
      if (input.hazard) {
        hazardDamage = await applyHazardDamage(tx, {
          player: updated!,
          config: input.hazard.config,
          rng: input.hazard.rng,
          transitSectors: effectiveRoute.slice(0, -1),
          arrival: false,
        });
        destroyedByHazard = hazardDamage?.shipDestroyed ?? false;
      }
      if (destroyedByHazard) {
        // Lost in transit before the stop: the journey ended there with no
        // contact to report — never the interrupted-without-contact ghost.
        interrupted = false;
        refunded = pendingRefund;
      } else {
        // The forced contact decides whether the stop is real — BEFORE the
        // stop's arrival hazard roll, mines and limpets, so a false stop never
        // takes the full-chance roll a pass-through sector should not (#275).
        npcEncounter = await maybeEncounter(tx, {
          player: updated!,
          tables: input.npc.tables,
          shipCatalog: input.npc.shipCatalog,
          rng: input.npc.rng,
          now,
          forceSpawn: true,
          ...(input.npc.customs ? { customs: input.npc.customs } : {}),
        });
        const tentativeStop = destination;
        const remaining = route.slice(effectiveRoute.length);
        if (npcEncounter) {
          // Confirmed stop. The contact may have rewritten the row (ambush
          // loot/XP, customs fine, destruction) — never write stale fields.
          refunded = pendingRefund;
          const ambushKilled = npcEncounter.ambush?.shipDestroyed ?? false;
          if (refunded > 0 && !ambushKilled) {
            // Destruction zeroes the tank anyway; otherwise hand back the unflown share.
            await tx
              .update(players)
              .set({ turns: sql`${players.turns} + ${refunded}` })
              .where(eq(players.id, player.id));
          }
          updated = await selectPlayer(tx, player.id);
          if (input.hazard && !ambushKilled) {
            const stopHazard = await applyHazardDamage(tx, {
              player: updated,
              config: input.hazard.config,
              rng: input.hazard.rng,
            });
            hazardDamage = mergeHazardReports(hazardDamage, stopHazard);
            destroyedByHazard = hazardDamage?.shipDestroyed ?? false;
            // The pod carried the player off — a pending contact has no one to meet.
            if (destroyedByHazard && npcEncounter.pendingExpiresAt) await clearPendingCombat(tx, player.id);
          }
        } else if (remaining.length > 0) {
          // Ghost recovery: nothing materialized, so the stop was only a
          // pass-through — finish the planned route at the full cost already
          // charged, rolling the stop at the transit chance.
          interrupted = false;
          const moreVisits = await recordRouteVisits(tx, updated!, remaining, now);
          visits = { xpAwarded: visits.xpAwarded + moreVisits.xpAwarded, fields: moreVisits.fields };
          // Start from post-first-leg truth (updated!), then fold any fresh
          // exploration XP/stats from the remainder, then add remaining hops
          // to distanceTraveled (first-leg hops were already counted).
          warpStats = {
            ...((updated!.stats as Record<string, number>) ?? {}),
            ...((moreVisits.fields.stats as Record<string, number> | undefined) ?? {}),
          };
          warpStats.distanceTraveled = (warpStats.distanceTraveled ?? 0) + remaining.length;
          destination = remaining[remaining.length - 1]!;
          effectiveRoute = route;
          [updated] = await tx
            .update(players)
            .set({
              sectorNumber: destination,
              ...(moreVisits.fields.xp !== undefined ? { xp: moreVisits.fields.xp, level: moreVisits.fields.level } : {}),
              stats: warpStats,
            })
            .where(eq(players.id, player.id))
            .returning();
          if (input.hazard) {
            const moreHazard = await applyHazardDamage(tx, {
              player: updated!,
              config: input.hazard.config,
              rng: input.hazard.rng,
              transitSectors: [tentativeStop, ...remaining.slice(0, -1)],
            });
            hazardDamage = mergeHazardReports(hazardDamage, moreHazard);
            destroyedByHazard = hazardDamage?.shipDestroyed ?? false;
          }
        } else {
          // Truncated to the planned destination somehow — never claim
          // interrupt; the stop IS the destination, so it rolls arrival.
          interrupted = false;
          if (input.hazard) {
            const stopHazard = await applyHazardDamage(tx, {
              player: updated!,
              config: input.hazard.config,
              rng: input.hazard.rng,
            });
            hazardDamage = mergeHazardReports(hazardDamage, stopHazard);
            destroyedByHazard = hazardDamage?.shipDestroyed ?? false;
          }
        }
      }
    } else if (input.hazard) {
      // Hazards: full-chance roll at the destination, reduced-chance roll for
      // every hazard sector warped THROUGH. Tesseract jumps have no pass-through
      // hops but are NOT exempt at arrival (only wormholes bypass everything).
      hazardDamage = await applyHazardDamage(tx, {
        player: updated!,
        config: input.hazard.config,
        rng: input.hazard.rng,
        transitSectors: effectiveRoute.slice(0, -1),
      });
      // Hull spec §5: destruction ends the arrival sequence (pod placed the player).
      destroyedByHazard = hazardDamage?.shipDestroyed ?? false;
    }

    // Hull spec §5: ANY destruction so far — hazard or a fatal forced-contact
    // ambush — ends the arrival sequence. The pod already placed the player
    // and activated a garage/starter hull, which this sector's mines and
    // limpets must never see (same safe ordering as movePlayer).
    const destroyedOnArrival = destroyedByHazard || (npcEncounter?.ambush?.shipDestroyed ?? false);

    // v1: ordnance/NPC triggers fire at the FINAL sector only.
    const encounter =
      input.ordnance && !destroyedOnArrival
        ? await applyEntryTriggers(tx, { player: updated!, catalog: input.ordnance.catalog, rng: input.ordnance.rng, now })
        : null;
    // Limpets at the arrival sector, after mines (tesseract arrivals
    // included). A destroyed arrival latches nothing — hull spec §5.
    if (input.limpets && !destroyedOnArrival && !encounter?.shipDestroyed) {
      await trackLimpetCarrier(tx, { playerId: player.id, sectorNumber: destination, now });
      await applyLimpetLatch(tx, {
        player: updated!,
        wasCloaked: isCloaked(player.cloakedUntil, now),
        config: input.limpets.config,
        now,
      });
    }
    // Sector intel at the FINAL sector only (v1 trigger rule — pass-through hops are unseen).
    if (!destroyedOnArrival && !encounter?.shipDestroyed) {
      await reportSectorArrival(tx, { player: updated!, sectorNumber: destination, wasCloaked: isCloaked(player.cloakedUntil, now), now });
    }
    // Clean (or ghost-recovered) arrivals roll normally. True interrupts
    // already hold their forced contact above. Aggression goes through the
    // same rollAggression + bounty-override path as plain moves.
    if (!interrupted && input.npc && !destroyedOnArrival && !encounter?.shipDestroyed && !npcEncounter) {
      npcEncounter = await maybeEncounter(tx, {
        player: updated!,
        tables: input.npc.tables,
        shipCatalog: input.npc.shipCatalog,
        rng: input.npc.rng,
        now,
        forceSpawn: false,
        ...(input.npc.customs ? { customs: input.npc.customs } : {}),
      });
    }

    // STARNAV chart (spec §3.2): the FINAL sector is the sighting (pass-through
    // hops are visits only — the captain never saw them). Best-effort.
    await recordChartArrival(tx, { playerId: player.id, galaxyId: player.galaxyId, sectorNumber: destination, now, source: "warpTo" });

    await notifyPresenceMove(tx, player.id, player.galaxyId, player.sectorNumber, destination);
    // Return the truth: destruction, ambush wins, customs scans and the
    // confirmed-stop refund all rewrite the row after `updated` was read.
    const finalPlayer = await selectPlayer(tx, player.id);
    return {
      player: finalPlayer,
      route: effectiveRoute,
      plannedHops: route.length,
      hopsCompleted: effectiveRoute.length,
      cost: cost - refunded,
      refunded,
      interrupted,
      xpAwarded: visits.xpAwarded,
      hazardDamage,
      encounter,
      npcEncounter,
    };
  });
}

/** Concatenate hazard reports from a truncated hop + ghost-recovery remainder. */
function mergeHazardReports(
  a: HazardDamageReport | null,
  b: HazardDamageReport | null
): HazardDamageReport | null {
  if (!a) return b;
  if (!b) return a;
  return {
    effects: [...a.effects, ...b.effects],
    totalDamage: a.totalDamage + b.totalDamage,
    hullDamage: a.hullDamage + b.hullDamage,
    shipDestroyed: a.shipDestroyed || b.shipDestroyed,
  };
}

/**
 * Read-only route + cost quote (v1 warpPreview, sans the 5-min cache).
 * Carries ⚠ hazard markers for route sectors the player KNOWS (visited) —
 * and deliberately NO deployables intel: v1's "fighters waiting at the
 * destination" died with sector fighters (2026-07-14); StarNav ≥2 scans
 * are the only deployables source.
 */
export async function warpPreview(
  db: Db,
  player: PlayerRow,
  toSector: number
): Promise<{
  reachable: boolean;
  visited: boolean;
  corpBuoy: boolean;
  allowed: boolean;
  route: number[];
  routeMasked: Array<number | null>;
  distance: number;
  cost: number | null;
  tesseractCost: number | null;
  turnsRemaining: number;
  canAfford: boolean;
  tesseractCanAfford: boolean;
  warpLevel: number;
  warpOptimizerInstalled: boolean;
  hazards: Array<{ sectorNumber: number; hazardTypes: string[] }>;
}> {
  const [shipRow] = await db
    .select()
    .from(ships)
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
    .limit(1);
  const tech = normalizeTech(shipRow?.upgrades);
  const [visitedRow] = await db
    .select({ sectorNumber: sectorVisits.sectorNumber })
    .from(sectorVisits)
    .where(and(eq(sectorVisits.playerId, player.id), eq(sectorVisits.sectorNumber, toSector)))
    .limit(1);
  // #584: corp-owned planet = shared buoy — same gate as checkWarpDestination.
  const corpPlanetBuoy = !visitedRow && (await corpOwnsPlanetInSector(db, player, toSector));
  const allowed = canWarpToSector({ visited: !!visitedRow, corpPlanetBuoy });
  // Security review A7 (2026-08-04): the preview is a FREE query — no turn
  // cost, no destination gate — and it used to hand any integer a client sent
  // straight to an unbounded galaxy BFS. `nav.warpPreview({toSector: 99999999})`
  // therefore walked the whole link graph, once per call, at line speed.
  //
  // The warp mutation demands the destination EXIST and be allowed
  // (checkWarpDestination: visited OR corp planet buoy). The preview
  // short-circuits on the same fact before touching the link graph: a route
  // to a sector you may not warp to is information the client cannot use.
  // A non-existent sector can never carry a visit or corp planet, so this
  // closes the arbitrary-integer case too. findRoute itself is hop- and
  // node-capped.
  const route =
    toSector === player.sectorNumber
      ? []
      : allowed
        ? await findRoute(db, player.galaxyId, player.sectorNumber, toSector)
        : null;

  // Hazards only for KNOWN sectors on the route: visited map data, no scouting.
  // #501: the same known-set masks the route itself — unvisited hops go out
  // as MASKED_ROUTE_HOP / null, so repeated previews can't map corridors.
  let hazardMarkers: Array<{ sectorNumber: number; hazardTypes: string[] }> = [];
  let knownSet = new Set<number>();
  if (route && route.length > 0) {
    const known = await db
      .select({ sectorNumber: sectorVisits.sectorNumber })
      .from(sectorVisits)
      .where(and(eq(sectorVisits.playerId, player.id), inArray(sectorVisits.sectorNumber, route)));
    knownSet = new Set(known.map((k) => k.sectorNumber));
    if (knownSet.size > 0) {
      const hazardRows = await db
        .select({ sectorNumber: hazards.sectorNumber, hazardType: hazards.hazardType })
        .from(hazards)
        .where(and(eq(hazards.galaxyId, player.galaxyId), inArray(hazards.sectorNumber, [...knownSet])));
      const bySector = new Map<number, string[]>();
      for (const h of hazardRows) bySector.set(h.sectorNumber, [...(bySector.get(h.sectorNumber) ?? []), h.hazardType]);
      hazardMarkers = [...bySector.entries()]
        .map(([sectorNumber, hazardTypes]) => ({ sectorNumber, hazardTypes }))
        .sort((a, b) => route.indexOf(a.sectorNumber) - route.indexOf(b.sectorNumber));
    }
  }
  const routeMasked = (route ?? []).map((n) => (knownSet.has(n) ? n : null));

  // Affordability rides the quote (v2.0.4): turns are MATERIALIZED read-only
  // via the lazy-regen helper — same math as spendTurns, but NO write; the
  // warp mutation stays the one place turns actually reset/spend.
  const now = new Date();
  const { config: turnCosts, state: turnState } = await turnStateFor(db, player, now);
  const turnsRemaining = turnState.remaining;
  const cost =
    route && tech.warpDrive.installed
      ? warpTurnCost(
          route.length,
          tech.warpDrive.level,
          !!tech.modules["warp_optimizer"],
          explorerWarpDiscount(await getRolesConfig(db, player.galaxyId), player.stats as Record<string, number>)
        )
      : null;
  const tesseractCost = tech.tesseract.installed ? turnCosts.costs.tesseract : null;

  return {
    reachable: route !== null,
    /** Personal visit — chart / list tint; not the warp gate alone (#584). */
    visited: !!visitedRow,
    /** Destination holds a corp-owned planet for this captain (#584 buoy). */
    corpBuoy: corpPlanetBuoy,
    /**
     * Warp/tesseract destination allowed (visited OR corp buoy). Additive —
     * older clients ignore it and still key off `visited`.
     */
    allowed,
    route: routeMasked.map((n) => n ?? MASKED_ROUTE_HOP),
    routeMasked,
    distance: route?.length ?? 0,
    cost,
    tesseractCost,
    turnsRemaining,
    // The Execute gate must mean EXECUTABLE: warp/tesseract both refuse
    // destinations that fail checkWarpDestination, so `allowed` folds in
    // here rather than being a second field the client must remember
    // (playtest 2026-08-03: preview said canAfford, warp 412'd).
    canAfford: cost !== null && turnsRemaining >= cost && allowed,
    tesseractCanAfford: tesseractCost !== null && turnsRemaining >= tesseractCost && allowed,
    warpLevel: tech.warpDrive.level,
    warpOptimizerInstalled: !!tech.modules["warp_optimizer"],
    hazards: hazardMarkers,
  };
}

export interface ScannerSector {
  number: number;
  distance: number;
  detail: DetailTier;
  region: string | null;
  /** Sector territory (federation | pirate | unincorporated) — map faction halos. */
  territory: string | null;
  /** World-grid coordinates — the sweep map draws contacts on their true bearing. */
  gridX: number;
  gridY: number;
  /** Linked sector numbers, RESTRICTED to the returned set (no intel beyond scan range). */
  connections: number[];
  portCount: number | null;
  /** Player-built trading posts — a shop is a destination, so StarNav marks it. */
  tradingPostCount: number | null;
  planetCount: number | null;
  landmarkCount: number | null;
  playerCount: number | null;
  npcCount: number | null;
  /** PIRATE contacts among npcCount (full tier only) — the hostile marker. */
  hostileNpcCount: number | null;
}

/** A sector one hop past the sweep: a number and a bearing, nothing else. */
export interface GhostContact {
  number: number;
  bearing: string;
}

/**
 * The EFFECTIVE StarNav sensors for the passive sweep — the ONE computation
 * `scannerData` and `nav.chart` (layersUnlocked) share, so the chart can never
 * name a layer the sweep would not have fed.
 */
export async function starNavSensors(
  db: Db,
  player: PlayerRow
): Promise<{ level: number; range: number; seesCloaked: boolean }> {
  const [shipRow] = await db
    .select()
    .from(ships)
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
    .limit(1);
  const tech = normalizeTech(shipRow?.upgrades);
  const baseLevel = tech.starNav.installed ? tech.starNav.level : 0;
  // Cartographer's Dream sensor_mastery: the passive sweep reads +1 EFFECTIVE
  // StarNav (range AND detail) — the drive itself is untouched.
  const scanCatalog = await getShipCatalog(db, player.galaxyId);
  const scanClass = scanCatalog.classes.find((c) => c.key === shipRow?.classKey);
  const level = baseLevel + sensorScanBonus(scanClass);
  // #383: the Cartographer's sweep reaches 4 hops (scanRangeCap) — the only
  // way its +1 still counts at StarNav 4–5.
  const range = starNavRange(level, scanRangeCap(scanClass));
  // StarNav 4+ (or a sensor_edge hull) sees through cloaks — the same rule the
  // sector view uses, from the same domain helper.
  const seesCloaked = seesThroughCloaks(tech.starNav.level, scanClass);
  return { level, range, seesCloaked };
}

/** Passive StarNav sweep (v1 getScannerData): free, detail tier by level × hops. */
export async function scannerData(
  db: Db,
  player: PlayerRow
): Promise<{ level: number; range: number; sectors: ScannerSector[]; ghostContacts: GhostContact[] }> {
  const { level, range, seesCloaked: seesCloakedOnScan } = await starNavSensors(db, player);
  if (range === 0) return { level, range, sectors: [], ghostContacts: [] };

  const distance = new Map<number, number>([[player.sectorNumber, 0]]);
  // Adjacency captured out of the SAME BFS link reads (no per-sector queries):
  // links are stored both ways, but record symmetrically so a one-way row
  // still draws its edge.
  const adjacency = new Map<number, Set<number>>();
  const recordLink = (from: number, to: number) => {
    if (!adjacency.has(from)) adjacency.set(from, new Set());
    if (!adjacency.has(to)) adjacency.set(to, new Set());
    adjacency.get(from)!.add(to);
    adjacency.get(to)!.add(from);
  };
  let frontier = [player.sectorNumber];
  for (let d = 1; d <= range && frontier.length > 0; d++) {
    const links = await db
      .select({ fromSector: sectorLinks.fromSector, toSector: sectorLinks.toSector })
      .from(sectorLinks)
      .where(and(eq(sectorLinks.galaxyId, player.galaxyId), inArray(sectorLinks.fromSector, frontier)));
    for (const l of links) recordLink(l.fromSector, l.toSector);
    frontier = [...new Set(links.map((l) => l.toSector))].filter((n) => !distance.has(n));
    for (const n of frontier) distance.set(n, d);
  }
  // The outermost ring's own out-links were never queried (BFS stops expanding
  // at range) — one extra read so rim-to-rim edges draw on the map too. The
  // same read is what the ghost ring is built from: everything those links
  // reach that the sweep never resolved.
  let beyondRim: number[] = [];
  if (frontier.length > 0) {
    const rim = await db
      .select({ fromSector: sectorLinks.fromSector, toSector: sectorLinks.toSector })
      .from(sectorLinks)
      .where(and(eq(sectorLinks.galaxyId, player.galaxyId), inArray(sectorLinks.fromSector, frontier)));
    for (const l of rim) recordLink(l.fromSector, l.toSector);
    beyondRim = [...new Set(rim.map((l) => l.toSector))].filter((n) => !distance.has(n));
  }
  // Hop-0 current sector included (full detail — you're standing in it): the
  // UI keys the map center on hopsFromPlayer === 0.
  const found = [...distance.keys()];
  const inRange = (n: number) => distance.has(n);

  const [sectorRows, portRows, planetRows, landmarkRows, playerRows, npcRows, hostileNpcRows, tradingPostRows] = await Promise.all([
    db.select({ number: sectors.number, region: sectors.region, territory: sectors.territory, gridX: sectors.gridX, gridY: sectors.gridY }).from(sectors)
      .where(and(eq(sectors.galaxyId, player.galaxyId), inArray(sectors.number, found))),
    db.select({ sectorNumber: ports.sectorNumber, n: sql<number>`count(*)::int` }).from(ports)
      .where(and(eq(ports.galaxyId, player.galaxyId), inArray(ports.sectorNumber, found))).groupBy(ports.sectorNumber),
    db.select({ sectorNumber: planets.sectorNumber, n: sql<number>`count(*)::int` }).from(planets)
      .where(and(eq(planets.galaxyId, player.galaxyId), inArray(planets.sectorNumber, found))).groupBy(planets.sectorNumber),
    db.select({ sectorNumber: landmarks.sectorNumber, n: sql<number>`count(*)::int` }).from(landmarks)
      .where(and(eq(landmarks.galaxyId, player.galaxyId), inArray(landmarks.sectorNumber, found))).groupBy(landmarks.sectorNumber),
    // Contacts must be VISIBLE, not merely enrolled here. This counted every
    // player row in the sector — including captains with no active ship, ones
    // landed on a planet, cloaked ones, and the viewer themselves — so sector
    // 0 (spawn, and where everyone respawns) reported a crowd the Nav tab
    // then refused to list. Worse, a cloaked player still bumped the number,
    // which leaked exactly what the cloak is for.
    //
    // Same four rules the sector view applies, so the count and the list can
    // never disagree again.
    db
      .select({ sectorNumber: players.sectorNumber, n: sql<number>`count(*)::int` })
      .from(players)
      .innerJoin(ships, and(eq(ships.playerId, players.id), eq(ships.active, true)))
      .where(
        and(
          eq(players.galaxyId, player.galaxyId),
          inArray(players.sectorNumber, found),
          isNull(players.leftAt),
          ne(players.id, player.id),
          isNull(ships.landedOnPlanet),
          seesCloakedOnScan ? undefined : or(isNull(players.cloakedUntil), dsqlLt(players.cloakedUntil))
        )
      )
      .groupBy(players.sectorNumber),
    db.select({ sectorNumber: npcs.sectorNumber, n: sql<number>`count(*)::int` }).from(npcs)
      .where(and(eq(npcs.galaxyId, player.galaxyId), inArray(npcs.sectorNumber, found), eq(npcs.alive, true)))
      .groupBy(npcs.sectorNumber),
    db.select({ sectorNumber: npcs.sectorNumber, n: sql<number>`count(*)::int` }).from(npcs)
      .where(and(eq(npcs.galaxyId, player.galaxyId), inArray(npcs.sectorNumber, found), eq(npcs.alive, true), eq(npcs.npcType, "PIRATE")))
      .groupBy(npcs.sectorNumber),
    // Player-built posts, counted per sector so StarNav can mark a shop the
    // way it marks a port. Joined through planets because a post is located
    // by its planet, not by a sector column of its own.
    db
      .select({ sectorNumber: planets.sectorNumber, n: sql<number>`count(*)::int` })
      .from(tradingPosts)
      .innerJoin(planets, eq(planets.id, tradingPosts.planetId))
      .where(and(eq(planets.galaxyId, player.galaxyId), inArray(planets.sectorNumber, found)))
      .groupBy(planets.sectorNumber)
  ]);
  const count = (rows: Array<{ sectorNumber: number; n: number }>, n: number) =>
    rows.find((r) => r.sectorNumber === n)?.n ?? 0;

  const result = sectorRows
    .map((s): ScannerSector => {
      const hops = distance.get(s.number)!;
      // Hop 0 is where you're PARKED — always full detail regardless of device tier.
      const detail = hops === 0 ? "full" : starNavDetailTier(level, hops);
      // The query already excludes the viewer (and the invisible), so this no
      // longer subtracts one at hop 0 — doing both would undercount by one in
      // your own sector.
      const playerCount = count(playerRows, s.number);
      return {
        number: s.number,
        distance: hops,
        detail,
        region: s.region,
        territory: s.territory,
        gridX: s.gridX,
        gridY: s.gridY,
        connections: [...(adjacency.get(s.number) ?? [])]
          .filter((n) => n !== s.number && inRange(n))
          .sort((a, b) => a - b),
        portCount: detail === "empty" ? null : count(portRows, s.number),
        tradingPostCount: detail === "empty" ? null : count(tradingPostRows, s.number),
        planetCount: detail === "empty" ? null : count(planetRows, s.number),
        landmarkCount: detail === "empty" ? null : count(landmarkRows, s.number),
        playerCount: detail === "full" ? playerCount : null,
        npcCount: detail === "full" ? count(npcRows, s.number) : null,
        hostileNpcCount: detail === "full" ? count(hostileNpcRows, s.number) : null,
      };
    })
    .sort((a, b) => a.distance - b.distance || a.number - b.number);

  // Ghost contacts (gap #38): top-tier sensors get a bearing on what lies one
  // hop past the sweep — number + compass point only, no region, no counts,
  // no links. Below the gate the ring stays empty and nothing extra is read.
  const here = result.find((s) => s.distance === 0);
  let ghostContacts: GhostContact[] = [];
  if (starNavSeesGhostContacts(level) && beyondRim.length > 0 && here) {
    const ghostRows = await db
      .select({ number: sectors.number, gridX: sectors.gridX, gridY: sectors.gridY })
      .from(sectors)
      .where(and(eq(sectors.galaxyId, player.galaxyId), inArray(sectors.number, beyondRim)));
    ghostContacts = ghostRows
      .map((g) => ({ number: g.number, bearing: bearingFromDelta(g.gridX - here.gridX, g.gridY - here.gridY) ?? "N" }))
      .sort((a, b) => a.number - b.number);
  }
  // STARNAV chart (spec §3.2): every resolved sector persists at its tier,
  // ghost contacts as `ghost` (number only). Own short transaction, best-effort
  // — the sweep response above is bit-identical with or without it.
  const seenAt = new Date().toISOString();
  const sightings: ChartSightingAt[] = result.map((s) => ({
    sectorNumber: s.number,
    detail: s.detail,
    seenAt,
    region: s.region,
    territory: s.territory,
    gridX: s.gridX,
    gridY: s.gridY,
    links: s.connections,
    ...(s.detail !== "empty"
      ? { poi: { ports: s.portCount, tradingPosts: s.tradingPostCount, planets: s.planetCount, landmarks: s.landmarkCount } }
      : {}),
    ...(s.detail === "full" ? { live: { players: s.playerCount, npcs: s.npcCount, hostileNpcs: s.hostileNpcCount, seenAt } } : {}),
  }));
  for (const g of ghostContacts) sightings.push({ sectorNumber: g.number, detail: "ghost", seenAt });
  // Enemy control as seen: FULL tier only (L4 at 1 hop, L5 at 2). A poi tier
  // shows a planet count, not who holds it, so it never records control; empty
  // tiers and ghosts never carry it either.
  await recordChartSightings(db, player.id, sightings, "scannerData", {
    control: { galaxyId: player.galaxyId, corpId: player.corpId, minDetail: "full" },
  });

  return { level, range, sectors: result, ghostContacts };
}
