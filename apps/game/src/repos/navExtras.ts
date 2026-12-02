/**
 * Nav extras — beacons (public messages in space), sector notes (private
 * captain's log), and landmark interaction (the world spec §3 effects
 * finally paying out of their loot budgets).
 */
import { and, eq, sql as dsql } from "drizzle-orm";
import { gameLog, landmarks, navBeacons, outboxEvents, playerInsignia, players, sectors, sectorVisits, ships, type Db } from "@bbs/db";
import { NAV_BEACON_ITEM_KEY, TURN_COSTS, boostCredits, insigniaDefFor, normalizeFavoriteTag, validateSectorName, type HazardDamageConfig } from "@bbs/domain";
import { lockUnspentInsignia } from "@bbs/jobs";
import { autoLaunch, inventoryOf } from "./items.js";
import { applyXpAwardSource, resolveScatter } from "./navExtrasHelpers.js";
import { applyHazardDamage, type HazardDamageReport } from "./nav.js";
import { noShipMessage } from "./destruction.js";
import { getTurnCosts } from "./config.js";
import { spendTurns } from "./turns.js";
import type { PlayerRow } from "./players.js";
import { recordCreditFlow } from "@bbs/jobs";

export class NavExtrasError extends Error {
  constructor(
    public readonly code:
      | "NOT_IN_GALAXY"
      | "NO_ACTIVE_SHIP"
      | "NOT_HERE"
      | "NO_BEACON"
      | "BEACON_EXISTS"
      | "NO_LANDMARK"
      | "COOLDOWN"
      | "DEPLETED"
      | "BAD_MESSAGE"
      | "INSUFFICIENT_INVENTORY"
      | "NO_MARK"
      | "ALREADY_NAMED"
      | "BAD_NAME"
      | "NOTE_RATE_LIMITED",
    message: string,
    /** Structured extras for the wire (`cause.details`), e.g. retryAfterSeconds. */
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * `navExtras.setNote` soft rate limit (starnav-spec v1.0 §8): 60 saves per
 * 10 minutes per captain — the usage memo found one captain at 10,400 saves
 * in 25 days. Same pattern as the `meta_social.chat` gate: count what already
 * HAPPENED in the window and refuse the next one. The ledger is `game_log`
 * (every successful mutation writes one row; a refused call writes none), so
 * the limit holds across instances and the rejection path is silent.
 */
export const NOTE_SAVE_LIMIT = { maxPerWindow: 60, windowMs: 10 * 60_000 } as const;

export async function assertNoteSaveAllowed(db: Db, input: { userId: string; now?: Date }): Promise<void> {
  const now = input.now ?? new Date();
  // Newest N saves ride the (user_id, id) index; the N-th-newest decides.
  const recent = await db
    .select({ at: gameLog.at })
    .from(gameLog)
    .where(and(eq(gameLog.userId, input.userId), eq(gameLog.action, "navExtras.setNote")))
    .orderBy(dsql`${gameLog.id} desc`)
    .limit(NOTE_SAVE_LIMIT.maxPerWindow);
  if (recent.length < NOTE_SAVE_LIMIT.maxPerWindow) return;
  const oldest = recent[recent.length - 1]!.at;
  const windowOpensAt = oldest.getTime() + NOTE_SAVE_LIMIT.windowMs;
  if (windowOpensAt <= now.getTime()) return;
  const retryAfterSeconds = Math.max(1, Math.ceil((windowOpensAt - now.getTime()) / 1000));
  throw new NavExtrasError(
    "NOTE_RATE_LIMITED",
    `Your log is filling faster than the relay can carry it — try again in ${retryAfterSeconds}s`,
    { retryAfterSeconds }
  );
}

const LANDMARK_COOLDOWN_HOURS = 24;
const LANDMARK_PAYOUT = { xp_trove: { xp: 100 }, lore_cache: { credits: 5_000 }, generic: { credits: 3_000 } } as const;

async function lockPlayer(tx: Tx, playerId: string): Promise<PlayerRow> {
  const [row] = await tx.select().from(players).where(eq(players.id, playerId)).for("update");
  if (!row || row.leftAt) throw new NavExtrasError("NOT_IN_GALAXY", "Not in an active season");
  return row;
}

/**
 * Drop a beacon in the current sector (one per player per sector). Consumes
 * one Navigation Beacon item — bought at a starport Supply shop (v1
 * buy-then-carry, 2026-07-15 ruling); deploying charges nothing.
 */
export async function deployBeacon(
  db: Db,
  input: { playerId: string; message: string }
): Promise<{ player: PlayerRow; beaconId: string; remaining: number }> {
  const message = input.message.trim();
  if (message.length < 1 || message.length > 140) throw new NavExtrasError("BAD_MESSAGE", "Beacon messages run 1-140 characters");
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const inventory = inventoryOf(player);
    const aboard = inventory[NAV_BEACON_ITEM_KEY] ?? 0;
    if (aboard < 1) {
      throw new NavExtrasError("INSUFFICIENT_INVENTORY", "No Navigation Beacon aboard — buy one at a starport's Supply shop");
    }
    inventory[NAV_BEACON_ITEM_KEY] = aboard - 1;
    const inserted = await tx
      .insert(navBeacons)
      .values({ galaxyId: player.galaxyId, sectorNumber: player.sectorNumber, playerId: player.id, message })
      .onConflictDoNothing()
      .returning({ id: navBeacons.id });
    if (!inserted[0]) throw new NavExtrasError("BEACON_EXISTS", "You already keep a beacon here");
    const [updated] = await tx
      .update(players)
      .set({ inventory })
      .where(eq(players.id, player.id))
      .returning();
    return { player: updated!, beaconId: inserted[0].id, remaining: aboard - 1 };
  });
}

/**
 * Recall your own beacon (free) — or shoot out somebody else's (v1
 * navRemoveBeaconV1: costs `turn_costs.beaconDestroy`, requires standing in
 * the beacon's sector, and puts a public story on the feed). v2 shipped only
 * the owner half, so the client's "💥 Destroy" button was a guaranteed error.
 */
export async function removeBeacon(
  db: Db,
  input: { playerId: string; beaconId: string; turnCost?: number; now?: Date }
): Promise<{ player: PlayerRow; destroyed: boolean; sectorNumber: number; ownerHandle: string | null }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const [beacon] = await tx
      .select()
      .from(navBeacons)
      .where(and(eq(navBeacons.id, input.beaconId), eq(navBeacons.galaxyId, player.galaxyId)))
      .limit(1);
    if (!beacon) throw new NavExtrasError("NO_BEACON", "No such beacon");

    if (beacon.playerId === player.id) {
      await tx.delete(navBeacons).where(eq(navBeacons.id, beacon.id));
      // Recall returns the beacon to the hold (the deploy consumed one) —
      // the mobile UI promises exactly this. Foreign destruction below must
      // NOT grant an item.
      const inventory = inventoryOf(player);
      inventory[NAV_BEACON_ITEM_KEY] = (inventory[NAV_BEACON_ITEM_KEY] ?? 0) + 1;
      const [updated] = await tx
        .update(players)
        .set({ inventory })
        .where(eq(players.id, player.id))
        .returning();
      return { player: updated!, destroyed: false, sectorNumber: beacon.sectorNumber, ownerHandle: player.handle };
    }

    // Foreign beacon: you have to be standing under it.
    if (beacon.sectorNumber !== player.sectorNumber) {
      throw new NavExtrasError("NOT_HERE", "You must be in the beacon's sector to destroy it");
    }
    const [owner] = await tx
      .select({ handle: players.handle })
      .from(players)
      .where(eq(players.id, beacon.playerId))
      .limit(1);
    const turnCost = input.turnCost ?? TURN_COSTS.beaconDestroy;
    const turnFields = await spendTurns(tx, player, turnCost, now);
    await tx.delete(navBeacons).where(eq(navBeacons.id, beacon.id));
    const [updated] = await tx.update(players).set(turnFields).where(eq(players.id, player.id)).returning();
    // playerId null = PUBLIC galaxy story (feed visibility rule).
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: null,
      eventType: "BeaconDestroyed",
      payload: {
        sectorNumber: beacon.sectorNumber,
        ownerPlayerId: beacon.playerId,
        ownerHandle: owner?.handle ?? null,
        destroyerHandle: player.handle,
        message: beacon.message,
      },
    });
    return { player: updated!, destroyed: true, sectorNumber: beacon.sectorNumber, ownerHandle: owner?.handle ?? null };
  });
}

/** Private captain's note on a visited sector. */
export async function setSectorNote(
  db: Db,
  input: { playerId: string; sectorNumber: number; note?: string | null; favorite?: boolean; tag?: string | null }
): Promise<void> {
  const set: { note?: string | null; favorite?: boolean; favoriteTag?: string | null } = {};
  if (input.note !== undefined) set.note = input.note?.trim().slice(0, 280) || null;
  if (input.favorite !== undefined) set.favorite = input.favorite;
  if (input.tag !== undefined) set.favoriteTag = normalizeFavoriteTag(input.tag);
  // A tag belongs to a favorite: un-starring drops it.
  if (input.favorite === false) set.favoriteTag = null;
  if (Object.keys(set).length === 0) return;
  const updated = await db
    .update(sectorVisits)
    .set(set)
    .where(and(eq(sectorVisits.playerId, input.playerId), eq(sectorVisits.sectorNumber, input.sectorNumber)))
    .returning({ sectorNumber: sectorVisits.sectorNumber });
  if (!updated[0]) throw new NavExtrasError("NOT_HERE", "You can only annotate sectors you know");
}

/** The captain's annotated/starred sectors (v1 sectorNotes list). */
export async function listSectorNotes(db: Db, playerId: string) {
  const { or: orOp, isNotNull } = await import("drizzle-orm");
  return db
    // lastVisitedAt is the ONLY timestamp sector_visits keeps — notes have no
    // own updated_at, so the wire says what the column means (v2.0.8: the
    // field used to be called updatedAt and was never note-edit time).
    .select({
      sectorNumber: sectorVisits.sectorNumber,
      note: sectorVisits.note,
      favorite: sectorVisits.favorite,
      favoriteTag: sectorVisits.favoriteTag,
      lastVisitedAt: sectorVisits.lastVisitedAt,
    })
    .from(sectorVisits)
    .where(and(eq(sectorVisits.playerId, playerId), orOp(isNotNull(sectorVisits.note), eq(sectorVisits.favorite, true))));
}

export interface ExploredSectorsQuery {
  limit: number;
  offset: number;
  search?: string | undefined;
  region?: string | undefined;
  favorite?: boolean | undefined;
  tag?: string | undefined;
  has?: "port" | "planet" | "landmark" | "wormhole" | "note" | undefined;
  sort: "recent" | "number" | "visits" | "oldest";
}

/**
 * The explored-sectors browser (gap #31). `sector_visits` records every sector
 * a captain has ever charted; before this the only window onto it was the
 * 8-entry "Recent Sectors" strip.
 *
 * Presence flags come back as EXISTS subqueries so the filter and the page can
 * be decided in ONE round trip over the whole chart; the names are then
 * fetched for the page only — a late-season chart runs to thousands of rows
 * and must never be assembled in memory.
 *
 * Wormhole presence counts mouths you can actually enter here: outbound links
 * plus bidirectional ones pointing back.
 */
export async function listExploredSectors(
  db: Db,
  player: PlayerRow,
  query: ExploredSectorsQuery
): Promise<{
  sectors: Array<{
    number: number;
    region: string;
    territory: string;
    playerName: string | null;
    firstVisitedAt: Date;
    lastVisitedAt: Date;
    visitCount: number;
    note: string | null;
    favorite: boolean;
    favoriteTag: string | null;
    ports: Array<{ name: string; archetype: string }>;
    planets: Array<{ name: string; mine: boolean }>;
    landmarks: Array<{ name: string; landmarkType: string }>;
    wormholes: number;
  }>;
  total: number;
  chartedTotal: number;
  regions: string[];
  tags: Array<{ tag: string; count: number }>;
}> {
  const { asc, desc, eq: eqOp, and: andOp, sql: sq } = await import("drizzle-orm");
  const { landmarks: landmarksTable, planets: planetsTable, ports: portsTable, wormholes: wormholesTable } = await import("@bbs/db");

  const galaxyId = player.galaxyId;
  const hasPort = sq<boolean>`exists (select 1 from ${portsTable} p where p.galaxy_id = ${galaxyId} and p.sector_number = ${sectorVisits.sectorNumber} and p.destroyed = false)`;
  const hasPlanet = sq<boolean>`exists (select 1 from ${planetsTable} pl where pl.galaxy_id = ${galaxyId} and pl.sector_number = ${sectorVisits.sectorNumber})`;
  const hasLandmark = sq<boolean>`exists (select 1 from ${landmarksTable} lm where lm.galaxy_id = ${galaxyId} and lm.sector_number = ${sectorVisits.sectorNumber})`;
  const hasWormhole = sq<boolean>`exists (select 1 from ${wormholesTable} wh where wh.galaxy_id = ${galaxyId} and (wh.from_sector = ${sectorVisits.sectorNumber} or (wh.bidirectional and wh.to_sector = ${sectorVisits.sectorNumber})))`;

  const filters = [eqOp(sectorVisits.playerId, player.id), eqOp(sectors.galaxyId, galaxyId)];
  if (query.region) filters.push(sq`${sectors.region}::text = ${query.region}`);
  if (query.favorite) filters.push(eqOp(sectorVisits.favorite, true));
  if (query.tag) filters.push(sq`${sectorVisits.favorite} and lower(${sectorVisits.favoriteTag}) = lower(${query.tag})`);
  if (query.has === "port") filters.push(hasPort);
  if (query.has === "planet") filters.push(hasPlanet);
  if (query.has === "landmark") filters.push(hasLandmark);
  if (query.has === "wormhole") filters.push(hasWormhole);
  if (query.has === "note") filters.push(sq`${sectorVisits.note} is not null and ${sectorVisits.note} <> ''`);
  if (query.search) {
    // A number matches the sector itself; text matches its bestowed name or
    // the captain's own note. `%` and `_` are escaped so a note full of
    // wildcards cannot widen someone else's search.
    const term = `%${query.search.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    const asNumber = Number.parseInt(query.search, 10);
    filters.push(
      Number.isFinite(asNumber)
        ? sq`(${sectorVisits.sectorNumber} = ${asNumber} or ${sectors.playerName} ilike ${term} or ${sectorVisits.note} ilike ${term})`
        : sq`(${sectors.playerName} ilike ${term} or ${sectorVisits.note} ilike ${term})`
    );
  }
  const where = andOp(...filters);

  const order =
    query.sort === "number"
      ? [asc(sectorVisits.sectorNumber)]
      : query.sort === "visits"
        ? [desc(sectorVisits.visitCount), asc(sectorVisits.sectorNumber)]
        : query.sort === "oldest"
          ? [asc(sectorVisits.firstVisitedAt), asc(sectorVisits.sectorNumber)]
          : [desc(sectorVisits.lastVisitedAt), asc(sectorVisits.sectorNumber)];

  const [pageRows, [totals], regionRows, tagRows] = await Promise.all([
    db
      .select({
        number: sectorVisits.sectorNumber,
        region: sectors.region,
        territory: sectors.territory,
        playerName: sectors.playerName,
        firstVisitedAt: sectorVisits.firstVisitedAt,
        lastVisitedAt: sectorVisits.lastVisitedAt,
        visitCount: sectorVisits.visitCount,
        note: sectorVisits.note,
        favorite: sectorVisits.favorite,
        favoriteTag: sectorVisits.favoriteTag,
      })
      .from(sectorVisits)
      .innerJoin(sectors, andOp(eqOp(sectors.galaxyId, galaxyId), eqOp(sectors.number, sectorVisits.sectorNumber)))
      .where(where)
      .orderBy(...order)
      .limit(query.limit)
      .offset(query.offset),
    db
      .select({ total: sq<number>`count(*)::int` })
      .from(sectorVisits)
      .innerJoin(sectors, andOp(eqOp(sectors.galaxyId, galaxyId), eqOp(sectors.number, sectorVisits.sectorNumber)))
      .where(where),
    db
      .selectDistinct({ region: sectors.region })
      .from(sectorVisits)
      .innerJoin(sectors, andOp(eqOp(sectors.galaxyId, galaxyId), eqOp(sectors.number, sectorVisits.sectorNumber)))
      .where(eqOp(sectorVisits.playerId, player.id)),
    db
      .select({ tag: sectorVisits.favoriteTag, count: sq<number>`count(*)::int` })
      .from(sectorVisits)
      .where(andOp(eqOp(sectorVisits.playerId, player.id), eqOp(sectorVisits.favorite, true), sq`${sectorVisits.favoriteTag} is not null`))
      .groupBy(sectorVisits.favoriteTag)
      .orderBy(asc(sectorVisits.favoriteTag)),
  ]);

  // chartedTotal is the unfiltered chart size — the header says "23 of 412"
  // without a second call whenever a filter is on.
  const chartedTotal = query.region || query.favorite || query.tag || query.has || query.search
    ? (
        await db
          .select({ total: sq<number>`count(*)::int` })
          .from(sectorVisits)
          .innerJoin(sectors, andOp(eqOp(sectors.galaxyId, galaxyId), eqOp(sectors.number, sectorVisits.sectorNumber)))
          .where(eqOp(sectorVisits.playerId, player.id))
      )[0]!.total
    : (totals?.total ?? 0);

  const numbers = pageRows.map((r) => r.number);
  const { inArray: inArrayOp } = await import("drizzle-orm");
  const [portRows, planetRows, landmarkRows, wormholeRows] = numbers.length
    ? await Promise.all([
        db
          .select({ n: portsTable.sectorNumber, name: portsTable.name, archetype: portsTable.archetype })
          .from(portsTable)
          .where(andOp(eqOp(portsTable.galaxyId, galaxyId), inArrayOp(portsTable.sectorNumber, numbers), eqOp(portsTable.destroyed, false))),
        db
          .select({ n: planetsTable.sectorNumber, name: planetsTable.name, ownerPlayerId: planetsTable.ownerPlayerId })
          .from(planetsTable)
          .where(andOp(eqOp(planetsTable.galaxyId, galaxyId), inArrayOp(planetsTable.sectorNumber, numbers))),
        db
          .select({ n: landmarksTable.sectorNumber, name: landmarksTable.name, landmarkType: landmarksTable.landmarkType })
          .from(landmarksTable)
          .where(andOp(eqOp(landmarksTable.galaxyId, galaxyId), inArrayOp(landmarksTable.sectorNumber, numbers))),
        db
          .select({ from: wormholesTable.fromSector, to: wormholesTable.toSector, bidirectional: wormholesTable.bidirectional })
          .from(wormholesTable)
          .where(eqOp(wormholesTable.galaxyId, galaxyId)),
      ])
    : [[], [], [], []];

  return {
    total: totals?.total ?? 0,
    chartedTotal,
    regions: regionRows.map((r) => String(r.region)).sort(),
    tags: tagRows.map((r) => ({ tag: r.tag!, count: r.count })),
    sectors: pageRows.map((row) => ({
      ...row,
      region: String(row.region),
      territory: String(row.territory),
      ports: portRows.filter((p) => p.n === row.number).map((p) => ({ name: p.name, archetype: p.archetype })),
      planets: planetRows
        .filter((p) => p.n === row.number)
        .map((p) => ({ name: p.name, mine: p.ownerPlayerId === player.id })),
      landmarks: landmarkRows.filter((l) => l.n === row.number).map((l) => ({ name: l.name, landmarkType: l.landmarkType })),
      wormholes: wormholeRows.filter((w) => w.from === row.number || (w.bidirectional && w.to === row.number)).length,
    })),
  };
}

/** Beacons: the captain's own everywhere + everyone's in one sector. */
export async function listBeacons(db: Db, player: PlayerRow) {
  const { players: playersTable } = await import("@bbs/db");
  const { inArray } = await import("drizzle-orm");
  const mine = await db
    .select({ id: navBeacons.id, sectorNumber: navBeacons.sectorNumber, message: navBeacons.message, createdAt: navBeacons.createdAt })
    .from(navBeacons)
    .where(and(eq(navBeacons.galaxyId, player.galaxyId), eq(navBeacons.playerId, player.id)));
  const inSectorRows = await db
    .select({ id: navBeacons.id, message: navBeacons.message, handle: playersTable.handle, playerId: navBeacons.playerId, createdAt: navBeacons.createdAt })
    .from(navBeacons)
    .innerJoin(playersTable, eq(playersTable.id, navBeacons.playerId))
    .where(and(eq(navBeacons.galaxyId, player.galaxyId), eq(navBeacons.sectorNumber, player.sectorNumber)));
  // Season insignia (beaconMark): a corsair's beacons carry the sigil glyph.
  const ownerIds = [...new Set(inSectorRows.map((b) => b.playerId))];
  const markRows = ownerIds.length
    ? await db
        .select({ playerId: playerInsignia.playerId, insigniaKey: playerInsignia.insigniaKey })
        .from(playerInsignia)
        .where(and(inArray(playerInsignia.playerId, ownerIds), eq(playerInsignia.slot, "beaconMark")))
    : [];
  const markBy = new Map(markRows.map((r) => [r.playerId, insigniaDefFor(r.insigniaKey)?.glyph ?? null]));
  const inSector = inSectorRows.map(({ playerId, ...b }) => ({ ...b, mark: markBy.get(playerId) ?? null }));
  return { mine, inSector };
}

/**
 * Season insignia §3 — sector naming (the map flex). Spends the holder's
 * ONE unspent cartographers_mark to bestow a display name on a sector they
 * have VISITED. Domain validates (length/charset/profanity); the name shows
 * on sector view, scans, and the nav map; admin.sectors.clearSectorName is
 * the revoke backstop.
 */
export async function nameSector(
  db: Db,
  input: { playerId: string; sectorNumber: number; name: string; denylist: string[] }
): Promise<{ sectorNumber: number; name: string }> {
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const validation = validateSectorName(input.name, input.denylist);
    if (!validation.ok) throw new NavExtrasError("BAD_NAME", validation.reason);
    // Hold gate: one unspent mark, locked — consumed below (once spent, gone).
    const mark = await lockUnspentInsignia(tx as never, player.id, "cartographers_mark");
    if (!mark) throw new NavExtrasError("NO_MARK", "You hold no unspent Cartographer's Mark");
    // Visited gate: only sectors the captain has charted themselves.
    const [visit] = await tx
      .select({ sectorNumber: sectorVisits.sectorNumber })
      .from(sectorVisits)
      .where(and(eq(sectorVisits.playerId, player.id), eq(sectorVisits.sectorNumber, input.sectorNumber)))
      .limit(1);
    if (!visit) throw new NavExtrasError("NOT_HERE", "You can only name sectors you have visited");
    const [sector] = await tx
      .select()
      .from(sectors)
      .where(and(eq(sectors.galaxyId, player.galaxyId), eq(sectors.number, input.sectorNumber)))
      .for("update");
    if (!sector) throw new NavExtrasError("NOT_HERE", "No such sector");
    if (sector.playerName) throw new NavExtrasError("ALREADY_NAMED", `Sector ${sector.number} already bears a name`);
    await tx
      .update(sectors)
      .set({ playerName: validation.name, namedByPlayerId: player.id })
      .where(and(eq(sectors.galaxyId, player.galaxyId), eq(sectors.number, input.sectorNumber)));
    await tx.update(playerInsignia).set({ spentAt: new Date() }).where(eq(playerInsignia.id, mark.id));
    return { sectorNumber: input.sectorNumber, name: validation.name };
  });
}

export interface LandmarkInteraction {
  player: PlayerRow;
  effect: "xp_trove" | "lore_cache" | "jump_gate" | "generic";
  xpGained: number;
  creditsGained: number;
  jumpedTo: number | null;
  budgetRemaining: number | null;
  depleted: boolean;
  /** §16: jump-gate arrivals (dead-star transits) roll the full-chance hazard arrival roll. */
  hazardDamage: HazardDamageReport | null;
}

/** Interact with the local landmark: budgets pay until picked clean (world spec §3). */
export async function interactLandmark(
  db: Db,
  input: {
    playerId: string;
    rng: () => number;
    sectorCount: number;
    /** Arrival hazard roll for jump-gate exits (§16 forced-jump ruling). */
    hazard?: { config: HazardDamageConfig; rng: () => number };
    now?: Date;
  }
): Promise<LandmarkInteraction> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    // Same gate as every nav path: pod-choice limbo has no hull to fly the
    // gate (or reach the site) with.
    const [ship] = await tx
      .select({ id: ships.id })
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .limit(1);
    if (!ship) throw new NavExtrasError("NO_ACTIVE_SHIP", noShipMessage(player));
    const [landmark] = await tx
      .select()
      .from(landmarks)
      .where(and(eq(landmarks.galaxyId, player.galaxyId), eq(landmarks.sectorNumber, player.sectorNumber)))
      .for("update");
    if (!landmark) throw new NavExtrasError("NO_LANDMARK", "Nothing of note here");

    // Per-player cooldown lives in stats (map of landmarkId → iso time).
    const stats = { ...(player.stats as Record<string, unknown>) };
    const cooldowns = { ...((stats.landmarkCooldowns ?? {}) as Record<string, string>) };
    const last = cooldowns[landmark.id];
    if (last && now.getTime() - new Date(last).getTime() < LANDMARK_COOLDOWN_HOURS * 3600_000) {
      throw new NavExtrasError("COOLDOWN", "The site has nothing more for you yet");
    }

    // Effect: derive from type (world spec §3 mapping); dead_star = jump gate.
    const effect: LandmarkInteraction["effect"] =
      landmark.landmarkType === "ancient_ruins" || landmark.landmarkType === "monolith"
        ? "xp_trove"
        : landmark.landmarkType === "crystal_garden"
          ? "lore_cache"
          : landmark.landmarkType === "dead_star"
            ? "jump_gate"
            : "generic";

    let xpGained = 0;
    let creditsGained = 0;
    let jumpedTo: number | null = null;
    let budgetRemaining = landmark.lootBudget;
    let depleted = false;

    if (effect === "jump_gate") {
      jumpedTo = resolveScatter(input.rng, input.sectorCount, player.sectorNumber);
    } else {
      const payout = effect === "xp_trove" ? 0 : effect === "lore_cache" ? LANDMARK_PAYOUT.lore_cache.credits : LANDMARK_PAYOUT.generic.credits;
      xpGained = effect === "xp_trove" ? LANDMARK_PAYOUT.xp_trove.xp : 0;
      if (landmark.lootBudget !== null && payout > 0) {
        creditsGained = Math.min(payout, landmark.lootBudget);
        budgetRemaining = landmark.lootBudget - creditsGained;
        depleted = budgetRemaining <= 0;
        if (creditsGained === 0) throw new NavExtrasError("DEPLETED", "Picked clean — someone beat you to it");
        await tx.update(landmarks).set({ lootBudget: budgetRemaining }).where(eq(landmarks.id, landmark.id));
        if (depleted) {
          await tx.insert(outboxEvents).values({
            galaxyId: player.galaxyId,
            playerId: null,
            eventType: "LandmarkDepleted",
            payload: { landmarkId: landmark.id, name: landmark.name },
          });
        }
      } else {
        creditsGained = payout;
      }
    }

    cooldowns[landmark.id] = now.toISOString();
    stats.landmarkCooldowns = cooldowns;
    // turn_costs.landmarkInteract (progression §5) — shipped 0 (v1 parity);
    // charged only on a successful interaction (cooldown/depleted abort first).
    const turnCosts = await getTurnCosts(tx as never, player.galaxyId);
    const turnFields = await spendTurns(tx, player, turnCosts.costs.landmarkInteract, now);
    const xpAward = await applyXpAwardSource(tx, player, xpGained, now);
    xpGained = xpAward.gained; // what actually landed (weight × dial × XP booster)
    // Credit booster: the bonus rides ON TOP of the cache — it never drains
    // the landmark's shared loot budget (that accounting used the base above).
    creditsGained = boostCredits(creditsGained, player.boosters, now);
    const [updated] = await tx
      .update(players)
      .set({
        credits: player.credits + creditsGained,
        stats,
        ...turnFields,
        ...xpAward.fields,
        ...(jumpedTo !== null ? { sectorNumber: jumpedTo } : {}),
      })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "landmark_payout", amount: creditsGained, now });
    if (jumpedTo !== null) {
      // A jump is a relocation: launch off any planet like move/warp do.
      await autoLaunch(tx, player.id);
      await tx
        .insert(sectorVisits)
        .values({ playerId: player.id, sectorNumber: jumpedTo, lastVisitedAt: now })
        .onConflictDoNothing();
    }
    // §16 ruling: a jump-gate exit is a forced-jump arrival — the same
    // full-chance hazard roll every other arrival path takes.
    const hazardDamage =
      jumpedTo !== null && input.hazard
        ? await applyHazardDamage(tx, { player: updated!, config: input.hazard.config, rng: input.hazard.rng })
        : null;
    // Destruction reshaped the row (turns 0, pod placement) — return the truth.
    const finalPlayer = hazardDamage?.shipDestroyed
      ? (await tx.select().from(players).where(eq(players.id, player.id)))[0]!
      : updated!;
    return { player: finalPlayer, effect, xpGained, creditsGained, jumpedTo, budgetRemaining, depleted, hazardDamage };
  });
}
