/**
 * Sector intel repository — the bounty hunter's toolkit:
 *  - #414 sensor buoys TATTLE: a deployed `sensor_buoys` stack alerts its
 *    owner (private `BuoyContact`) when a ship enters its sector;
 *  - #374 port informants: pay a port to report who enters ITS sector for N
 *    hours — one named captain or anyone (private `InformantTip`);
 *  - #373 last seen: every arrival writes a sighting the wanted board reads,
 *    age-bucketed.
 *
 * One arrival hook (`reportSectorArrival`) runs inside movePlayer / warpTo
 * (final sector) / wormholeTransit, next to the limpet hook. Everything here
 * reports SHIPS ENTERING — never planets (#338). Cloaked departures are
 * invisible unless the receiving captain's sensors pass `seesThroughCloaks`
 * (domain, THE one rule). Alert spam is gated per (owner, sector, entrant)
 * through `sector_watch_alerts`, shared by buoys and informants.
 */
import { and, eq, gt, inArray, isNull, ne, or, sql as dsql } from "drizzle-orm";
import { deployables, informants, outboxEvents, playerSightings, players, ports, sectorWatchAlerts, ships, type Db } from "@bbs/db";
import {
  SENSOR_BUOY_KIND,
  informantCost,
  informantHoursValid,
  lastSeenAge,
  seesThroughCloaks,
  boardSighting,
  watchReportsEntrant,
  type IntelConfig,
  type LastSeenAge,
} from "@bbs/domain";
import { recordCreditFlow } from "@bbs/jobs";
import type { PlayerRow } from "./players.js";
import { getIntelConfig, getShipCatalog } from "./config.js";
import { normalizeTech } from "./ship.js";
import { entitledPlanetSectors } from "./planetPrivacy.js";
import { assertDockedForMutation } from "./docking.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export class IntelError extends Error {
  constructor(
    public readonly code: "NOT_IN_GALAXY" | "NO_PORT" | "BAD_HOURS" | "BAD_TARGET" | "INFORMANT_CAP" | "INSUFFICIENT_CREDITS" | "NO_SUCH_INFORMANT",
    message: string
  ) {
    super(message);
  }
}

/**
 * Batch cloak sight: for each player, does their ACTIVE ship see through
 * cloaks? Reads the same inputs every other surface feeds the domain rule
 * (StarNav level + hull class for sensor_edge / council_writ / sensor_mastery).
 */
export async function cloakSightFor(tx: Tx | Db, galaxyId: string, playerIds: readonly string[]): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  if (playerIds.length === 0) return out;
  const rows = await tx
    .select({ playerId: ships.playerId, upgrades: ships.upgrades, classKey: ships.classKey })
    .from(ships)
    .where(and(inArray(ships.playerId, [...playerIds]), eq(ships.active, true)));
  const catalog = await getShipCatalog(tx as never, galaxyId);
  for (const r of rows) {
    out.set(r.playerId, seesThroughCloaks(normalizeTech(r.upgrades).starNav.level ?? 0, catalog.classes.find((c) => c.key === r.classKey)));
  }
  return out;
}

export interface ArrivalInput {
  /** The arriving player's row (post-move). */
  player: PlayerRow;
  sectorNumber: number;
  /** Cloak state at DEPARTURE (moving breaks the cloak in-tx before arrival). */
  wasCloaked: boolean;
  now: Date;
}

/**
 * THE arrival hook. Writes the sighting, then tells every buoy owner and
 * informant client watching this sector — at most once per cooldown per
 * (owner, sector, entrant). Silent for the entrant.
 */
export async function reportSectorArrival(tx: Tx, input: ArrivalInput): Promise<void> {
  const { player, sectorNumber, wasCloaked, now } = input;

  // 1. Sighting (#373).
  const pair = wasCloaked ? { cloakedSector: sectorNumber, cloakedAt: now } : { openSector: sectorNumber, openAt: now };
  await tx
    .insert(playerSightings)
    .values({ playerId: player.id, galaxyId: player.galaxyId, ...pair })
    .onConflictDoUpdate({ target: playerSightings.playerId, set: pair });

  // 2. Who is watching this sector?
  const [buoys, tips] = await Promise.all([
    tx
      .selectDistinct({ ownerPlayerId: deployables.ownerPlayerId })
      .from(deployables)
      .where(
        and(
          eq(deployables.galaxyId, player.galaxyId),
          eq(deployables.sectorNumber, sectorNumber),
          eq(deployables.kind, SENSOR_BUOY_KIND),
          ne(deployables.ownerPlayerId, player.id),
          or(isNull(deployables.expiresAt), gt(deployables.expiresAt, now))
        )
      ),
    tx
      .select({ id: informants.id, ownerPlayerId: informants.ownerPlayerId, targetPlayerId: informants.targetPlayerId, portName: informants.portName })
      .from(informants)
      .where(
        and(
          eq(informants.galaxyId, player.galaxyId),
          eq(informants.sectorNumber, sectorNumber),
          gt(informants.expiresAt, now),
          ne(informants.ownerPlayerId, player.id)
        )
      ),
  ]);
  if (buoys.length === 0 && tips.length === 0) return;

  const ownerIds = [...new Set([...buoys.map((b) => b.ownerPlayerId), ...tips.map((t) => t.ownerPlayerId)])];
  const [owners, sight, [ship], config] = await Promise.all([
    tx.select({ id: players.id, corpId: players.corpId, leftAt: players.leftAt }).from(players).where(inArray(players.id, ownerIds)),
    wasCloaked ? cloakSightFor(tx, player.galaxyId, ownerIds) : Promise.resolve(new Map<string, boolean>()),
    tx
      .select({ classKey: ships.classKey })
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .limit(1),
    getIntelConfig(tx as never, player.galaxyId, now),
  ]);
  const ownerOf = new Map(owners.filter((o) => !o.leftAt).map((o) => [o.id, o]));
  const buoyOwners = new Set(buoys.map((b) => b.ownerPlayerId));

  // One alert per owner: a matching informant outranks a buoy (it names the port).
  const alerts = new Map<string, { kind: "informant"; tip: (typeof tips)[number] } | { kind: "buoy" }>();
  for (const ownerId of ownerIds) {
    const owner = ownerOf.get(ownerId);
    if (!owner) continue;
    const base = {
      ownerPlayerId: ownerId,
      ownerCorpId: owner.corpId,
      entrantPlayerId: player.id,
      entrantCorpId: player.corpId,
      entrantCloaked: wasCloaked,
      ownerSeesCloaks: sight.get(ownerId) ?? false,
    };
    const tip = tips.find((t) => t.ownerPlayerId === ownerId && watchReportsEntrant({ ...base, namedTargetPlayerId: t.targetPlayerId }));
    if (tip) alerts.set(ownerId, { kind: "informant", tip });
    else if (buoyOwners.has(ownerId) && watchReportsEntrant({ ...base, namedTargetPlayerId: null })) alerts.set(ownerId, { kind: "buoy" });
  }
  if (alerts.size === 0) return;

  // 3. Spam gate: claim (owner, sector, entrant) only if the cooldown lapsed.
  const cutoff = new Date(now.getTime() - config.alertCooldownMinutes * 60_000);
  const claimed = await tx
    .insert(sectorWatchAlerts)
    .values([...alerts.keys()].map((ownerPlayerId) => ({ ownerPlayerId, sectorNumber, entrantPlayerId: player.id, lastAlertAt: now })))
    .onConflictDoUpdate({
      target: [sectorWatchAlerts.ownerPlayerId, sectorWatchAlerts.sectorNumber, sectorWatchAlerts.entrantPlayerId],
      set: { lastAlertAt: now },
      setWhere: dsql`${sectorWatchAlerts.lastAlertAt} <= ${cutoff.toISOString()}::timestamptz`,
    })
    .returning({ ownerPlayerId: sectorWatchAlerts.ownerPlayerId });
  if (claimed.length === 0) return;

  const entrant = {
    sectorNumber,
    entrantPlayerId: player.id,
    entrantHandle: player.handle,
    entrantShipClass: ship?.classKey ?? null,
    cloaked: wasCloaked,
  };
  await tx.insert(outboxEvents).values(
    claimed.map(({ ownerPlayerId }) => {
      const alert = alerts.get(ownerPlayerId)!;
      return alert.kind === "informant"
        ? {
            galaxyId: player.galaxyId,
            playerId: ownerPlayerId, // PRIVATE to the client
            eventType: "InformantTip",
            payload: { ...entrant, informantId: alert.tip.id, portName: alert.tip.portName, targeted: alert.tip.targetPlayerId !== null },
          }
        : {
            galaxyId: player.galaxyId,
            playerId: ownerPlayerId, // PRIVATE to the buoy owner
            eventType: "BuoyContact",
            payload: entrant,
          };
    })
  );
}

// ---------------------------------------------------------------------------
// Informants (#374)
// ---------------------------------------------------------------------------

export interface InformantRow {
  id: string;
  sectorNumber: number;
  portName: string;
  targetPlayerId: string | null;
  targetHandle: string | null;
  cost: number;
  createdAt: Date;
  expiresAt: Date;
}

/** Hire an informant at a live port in the caller's sector. Wallet-only; a credits sink. */
export async function hireInformant(
  db: Db,
  input: { playerId: string; hours: number; targetPlayerId?: string | null; config: IntelConfig; now?: Date }
): Promise<{ player: PlayerRow; informant: InformantRow }> {
  const now = input.now ?? new Date();
  const cfg = input.config.informant;
  if (!informantHoursValid(cfg, input.hours)) {
    throw new IntelError("BAD_HOURS", `An informant works ${cfg.minHours}–${cfg.maxHours} hours`);
  }
  // Docking gate + arrest flow (factions §4/§14) — informants are a port service.
  await assertDockedForMutation(db, { playerId: input.playerId, now });
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new IntelError("NOT_IN_GALAXY", "Not in an active season");

    const [port] = await tx
      .select({ name: ports.name })
      .from(ports)
      .where(and(eq(ports.galaxyId, player.galaxyId), eq(ports.sectorNumber, player.sectorNumber), eq(ports.destroyed, false)))
      .limit(1);
    if (!port) throw new IntelError("NO_PORT", "Informants work the docks — there is no port in this sector");

    let target: { id: string; handle: string } | null = null;
    if (input.targetPlayerId) {
      if (input.targetPlayerId === player.id) throw new IntelError("BAD_TARGET", "You don't need an informant to know where you are");
      const [row] = await tx
        .select({ id: players.id, handle: players.handle })
        .from(players)
        .where(and(eq(players.id, input.targetPlayerId), eq(players.galaxyId, player.galaxyId), isNull(players.leftAt)))
        .limit(1);
      if (!row) throw new IntelError("BAD_TARGET", "No such captain in this galaxy");
      target = row;
    }

    const [live] = await tx
      .select({ n: dsql<number>`count(*)::int` })
      .from(informants)
      .where(and(eq(informants.ownerPlayerId, player.id), gt(informants.expiresAt, now)));
    if ((live?.n ?? 0) >= cfg.maxActivePerPlayer) {
      throw new IntelError("INFORMANT_CAP", `You can keep at most ${cfg.maxActivePerPlayer} informants on the payroll`);
    }

    const cost = informantCost(cfg, input.hours, target !== null);
    if (player.credits < cost) throw new IntelError("INSUFFICIENT_CREDITS", `That informant wants ${cost.toLocaleString()} credits`);

    const expiresAt = new Date(now.getTime() + input.hours * 3_600_000);
    const [row] = await tx
      .insert(informants)
      .values({
        galaxyId: player.galaxyId,
        ownerPlayerId: player.id,
        sectorNumber: player.sectorNumber,
        portName: port.name,
        targetPlayerId: target?.id ?? null,
        cost,
        createdAt: now,
        expiresAt,
      })
      .returning();
    const [updated] = await tx
      .update(players)
      .set({ credits: player.credits - cost })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "informant_hire", amount: cost, now });
    return {
      player: updated!,
      informant: {
        id: row!.id,
        sectorNumber: row!.sectorNumber,
        portName: row!.portName,
        targetPlayerId: row!.targetPlayerId,
        targetHandle: target?.handle ?? null,
        cost,
        createdAt: row!.createdAt,
        expiresAt: row!.expiresAt,
      },
    };
  });
}

/** The caller's informants still on the job. */
export async function listInformants(db: Db, player: PlayerRow, now = new Date()): Promise<InformantRow[]> {
  const rows = await db
    .select({
      id: informants.id,
      sectorNumber: informants.sectorNumber,
      portName: informants.portName,
      targetPlayerId: informants.targetPlayerId,
      targetHandle: players.handle,
      cost: informants.cost,
      createdAt: informants.createdAt,
      expiresAt: informants.expiresAt,
    })
    .from(informants)
    .leftJoin(players, eq(players.id, informants.targetPlayerId))
    .where(and(eq(informants.ownerPlayerId, player.id), gt(informants.expiresAt, now)));
  return rows.sort((a, b) => a.expiresAt.getTime() - b.expiresAt.getTime());
}

/** Call an informant off early — no refund (they were paid up front). */
export async function dismissInformant(db: Db, input: { playerId: string; informantId: string }): Promise<void> {
  const deleted = await db
    .delete(informants)
    .where(and(eq(informants.id, input.informantId), eq(informants.ownerPlayerId, input.playerId)))
    .returning({ id: informants.id });
  if (deleted.length === 0) throw new IntelError("NO_SUCH_INFORMANT", "No such informant of yours");
}

// ---------------------------------------------------------------------------
// Last seen (#373)
// ---------------------------------------------------------------------------

export interface LastSeen {
  /** Null when the trail leads to a planet the viewer hasn't found (#338). */
  sectorNumber: number | null;
  age: LastSeenAge;
}

/** #500: the board's view of one captain — a publishable trail and/or a "seen recently" flag. */
export interface BoardLastSeen {
  /** The newest sighting at least an hour old (sector publishable), or null. */
  trail: LastSeen | null;
  /** A newer sighting exists that is still under the delay — no sector. */
  seenRecently: boolean;
}

/**
 * Last-seen for a set of captains, as THIS viewer may know it: the open
 * sighting (or the newer cloaked one if the viewer's sensors see through
 * cloaks), age-bucketed; cold trails (> 3 days) are omitted. #500: a
 * sighting's sector publishes only once it is an hour old
 * (`boardSighting`) — younger ones set `seenRecently` instead. A captain who
 * is LANDED in the sighted sector would place a planet there — the sector is
 * withheld unless the viewer is entitled to that planet's location.
 */
export async function lastSeenFor(db: Db, viewer: PlayerRow, targetIds: readonly string[], now = new Date()): Promise<Map<string, BoardLastSeen>> {
  const out = new Map<string, BoardLastSeen>();
  const ids = [...new Set(targetIds)];
  if (ids.length === 0) return out;
  const [rows, sight] = await Promise.all([
    db
      .select({
        playerId: playerSightings.playerId,
        openSector: playerSightings.openSector,
        openAt: playerSightings.openAt,
        cloakedSector: playerSightings.cloakedSector,
        cloakedAt: playerSightings.cloakedAt,
        currentSector: players.sectorNumber,
        landedOnPlanet: ships.landedOnPlanet,
      })
      .from(playerSightings)
      .innerJoin(players, eq(players.id, playerSightings.playerId))
      .leftJoin(ships, and(eq(ships.playerId, playerSightings.playerId), eq(ships.active, true)))
      .where(and(inArray(playerSightings.playerId, ids), eq(playerSightings.galaxyId, viewer.galaxyId))),
    cloakSightFor(db, viewer.galaxyId, [viewer.id]),
  ]);
  const seesCloaks = sight.get(viewer.id) ?? false;
  const picked: Array<{ playerId: string; trail: { sectorNumber: number; age: LastSeenAge } | null; seenRecently: boolean; onPlanet: boolean }> = [];
  for (const r of rows) {
    const { published, seenRecently } = boardSighting(
      r.openSector !== null && r.openAt ? { sectorNumber: r.openSector, at: r.openAt } : null,
      r.cloakedSector !== null && r.cloakedAt ? { sectorNumber: r.cloakedSector, at: r.cloakedAt } : null,
      seesCloaks,
      now
    );
    const age = published ? lastSeenAge(published.at, now) : null;
    const trail = published && age ? { sectorNumber: published.sectorNumber, age } : null;
    if (!trail && !seenRecently) continue;
    const onPlanet = !!trail && r.playerId !== viewer.id && !!r.landedOnPlanet && r.currentSector === trail.sectorNumber;
    picked.push({ playerId: r.playerId, trail, seenRecently, onPlanet });
  }
  const gated = picked.filter((p) => p.onPlanet).map((p) => p.trail!.sectorNumber);
  const entitled = gated.length ? await entitledPlanetSectors(db, viewer.id, gated) : new Set<number>();
  for (const p of picked) {
    const trail = p.trail
      ? { sectorNumber: p.onPlanet && !entitled.has(p.trail.sectorNumber) ? null : p.trail.sectorNumber, age: p.trail.age }
      : null;
    out.set(p.playerId, { trail, seenRecently: p.seenRecently });
  }
  return out;
}
