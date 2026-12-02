/**
 * STARNAV 2002 chart repository (starnav-spec v1.0 §3 / §7 / §8, 3.0 E11 leg 1).
 *
 * Two halves:
 *
 *   WRITES — `recordChartSightings` is called from INSIDE the procedures that
 *   already computed the facts (scannerData, scanSectors, buyIntel, the three
 *   arrival paths), and `recordChartPrices` from the price-showing ones
 *   (trade.port / trade.quote / trade.buy / trade.sell / the Exchange Price
 *   Board — leg 5). Best-effort by construction: the write runs in a SAVEPOINT
 *   (drizzle's nested transaction) and any failure is swallowed + logged, so a
 *   chart hiccup can never fail the move / scan / purchase it rides on. The
 *   never-downgrade rule is `@bbs/domain` mergeChartRow — the ONE copy — so the
 *   write is read-merge-write, serialized per captain with an advisory
 *   transaction lock (the sweep runs outside the player row lock).
 *
 *   READ — `chartPage` is the §7 `nav.chart` body: sector_chart ∪ sector_visits
 *   for THIS captain only, keyset-paged, masked per §8: links are filtered to
 *   pairs where both ends are known to the captain; a sector with no row is
 *   never returned, named, counted or linked.
 */
import { and, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import {
  deployables,
  landmarks,
  limpets,
  navBeacons,
  planets,
  players,
  ports,
  sectorChart,
  sectorLinks,
  sectorVisits,
  sectors,
  tradingPosts,
  type Db,
} from "@bbs/db";
import {
  CHART_DETAIL_RANK,
  mergeChartRow,
  type ChartControl,
  type ChartDetail,
  type ChartPriceSighting,
  type ChartRow,
  type ChartSighting,
} from "@bbs/domain";
import type { ChartSector } from "@bbs/contracts";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** Anything that can open a (nested) transaction. */
type Conn = Db | Tx;

export interface ChartSightingAt extends ChartSighting {
  sectorNumber: number;
}

/** DB row → the domain's ISO-stamped shape. */
function rowFromDb(r: typeof sectorChart.$inferSelect): ChartRow {
  return {
    detail: r.detail as ChartDetail,
    seenAt: r.seenAt.toISOString(),
    region: r.region,
    territory: r.territory,
    gridX: r.gridX,
    gridY: r.gridY,
    links: r.links ?? [],
    poi: (r.poi as ChartRow["poi"]) ?? null,
    live: (r.live as ChartRow["live"]) ?? null,
    hazards: r.hazards ?? [],
    deployables: (r.deployables as ChartRow["deployables"]) ?? [],
    prices: (r.prices as ChartRow["prices"]) ?? null,
    pricesAt: r.pricesAt ? r.pricesAt.toISOString() : null,
    control: (r.control as ChartRow["control"]) ?? null,
  };
}

/**
 * Merge + upsert the sightings for one captain. THROWS on failure — callers
 * go through `recordChartSightings` for the best-effort wrapper. Serialized
 * per captain: the advisory xact lock makes read-merge-write safe against a
 * concurrent sweep, so no sighting can ever overwrite a richer concurrent one.
 */
export async function writeChartSightings(tx: Tx, playerId: string, sightings: readonly ChartSightingAt[]): Promise<void> {
  if (sightings.length === 0) return;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`chart:${playerId}`}))`);
  const numbers = [...new Set(sightings.map((s) => s.sectorNumber))];
  const existingRows = await tx
    .select()
    .from(sectorChart)
    .where(and(eq(sectorChart.playerId, playerId), inArray(sectorChart.sectorNumber, numbers)))
    .for("update");
  const merged = new Map<number, ChartRow>(existingRows.map((r) => [r.sectorNumber, rowFromDb(r)]));
  for (const s of sightings) {
    const { sectorNumber, ...sighting } = s;
    merged.set(sectorNumber, mergeChartRow(merged.get(sectorNumber) ?? null, sighting));
  }
  const values = [...merged].map(([sectorNumber, row]) => ({
    playerId,
    sectorNumber,
    detail: row.detail,
    seenAt: new Date(row.seenAt),
    region: row.region,
    territory: row.territory,
    gridX: row.gridX,
    gridY: row.gridY,
    links: row.links,
    poi: row.poi,
    live: row.live,
    hazards: row.hazards,
    deployables: row.deployables,
    prices: row.prices,
    pricesAt: row.pricesAt ? new Date(row.pricesAt) : null,
    control: row.control,
  }));
  await tx
    .insert(sectorChart)
    .values(values)
    .onConflictDoUpdate({
      target: [sectorChart.playerId, sectorChart.sectorNumber],
      set: {
        detail: sql`excluded.detail`,
        seenAt: sql`excluded.seen_at`,
        region: sql`excluded.region`,
        territory: sql`excluded.territory`,
        gridX: sql`excluded.grid_x`,
        gridY: sql`excluded.grid_y`,
        links: sql`excluded.links`,
        poi: sql`excluded.poi`,
        live: sql`excluded.live`,
        hazards: sql`excluded.hazards`,
        deployables: sql`excluded.deployables`,
        prices: sql`excluded.prices`,
        pricesAt: sql`excluded.prices_at`,
        control: sql`excluded.control`,
      },
    });
}

/** Who is looking — enemy control is relative to the viewer AND their corp at sighting time. */
export interface ChartViewer {
  playerId: string;
  galaxyId: string;
  corpId: string | null;
}

/**
 * Enemy control (control colouring, memo reply 4) for a set of sectors, from
 * CURRENT ownership — i.e. at the moment of the sighting that calls it, with
 * the viewer's corp as it stands now. Every requested sector gets an entry
 * (zeros included: "seen, nobody else's" is a real observation).
 *
 *   - enemy planet = owned by a captain who is not the viewer and not in the
 *     viewer's corp (a corpless viewer: anyone else).
 *   - enemy port   = held (owner corp or captor set, not destroyed) and not
 *     the viewer's: not captured by the viewer, not held by the viewer's corp
 *     — the exact complement of the read path's `portsHeld`.
 *
 * Deployables are deliberately absent: their owners are never revealed
 * (2026-07-14 ruling), so they can never make a sector read enemy.
 */
export async function enemyControlBySector(
  conn: Conn,
  viewer: ChartViewer,
  numbers: readonly number[],
  at: string
): Promise<Map<number, ChartControl>> {
  const out = new Map<number, ChartControl>();
  const uniq = [...new Set(numbers)];
  if (uniq.length === 0) return out;
  for (const n of uniq) out.set(n, { enemyPlanets: 0, enemyPorts: 0, at });
  const [planetRows, portRows] = await Promise.all([
    conn
      .select({ sectorNumber: planets.sectorNumber, ownerPlayerId: planets.ownerPlayerId, ownerCorpId: players.corpId })
      .from(planets)
      .leftJoin(players, eq(players.id, planets.ownerPlayerId))
      .where(and(eq(planets.galaxyId, viewer.galaxyId), inArray(planets.sectorNumber, uniq), sql`${planets.ownerPlayerId} is not null`)),
    conn
      .select({ sectorNumber: ports.sectorNumber, ownerCorpId: ports.ownerCorpId, capturedByPlayerId: ports.capturedByPlayerId })
      .from(ports)
      .where(
        and(
          eq(ports.galaxyId, viewer.galaxyId),
          inArray(ports.sectorNumber, uniq),
          eq(ports.destroyed, false),
          sql`(${ports.ownerCorpId} is not null or ${ports.capturedByPlayerId} is not null)`
        )
      ),
  ]);
  for (const p of planetRows) {
    if (p.ownerPlayerId === viewer.playerId) continue;
    if (viewer.corpId && p.ownerCorpId === viewer.corpId) continue;
    out.get(p.sectorNumber)!.enemyPlanets += 1;
  }
  for (const p of portRows) {
    if (p.capturedByPlayerId === viewer.playerId) continue;
    if (viewer.corpId && p.ownerCorpId === viewer.corpId) continue;
    out.get(p.sectorNumber)!.enemyPorts += 1;
  }
  return out;
}

/**
 * Attach enemy control to every sighting at `minDetail` or richer that does
 * not already carry one (`minDetail` defaults to poi — the domain floor).
 */
async function withControl(
  conn: Conn,
  viewer: ChartViewer,
  sightings: readonly ChartSightingAt[],
  minDetail: ChartDetail = "poi"
): Promise<ChartSightingAt[]> {
  const floor = Math.max(CHART_DETAIL_RANK.poi, CHART_DETAIL_RANK[minDetail]);
  const needs = sightings.filter((s) => s.control === undefined && CHART_DETAIL_RANK[s.detail] >= floor);
  if (needs.length === 0) return [...sightings];
  // One timestamp per batch: the sighting's own (every sweep/scan batch is stamped once).
  const at = needs[0]!.seenAt;
  const control = await enemyControlBySector(conn, viewer, needs.map((s) => s.sectorNumber), at);
  return sightings.map((s) =>
    s.control === undefined && CHART_DETAIL_RANK[s.detail] >= floor
      ? { ...s, control: { ...control.get(s.sectorNumber)!, at: s.seenAt } }
      : s
  );
}

/**
 * Best-effort chart write (§3.2): a savepoint inside the caller's transaction
 * (or its own short transaction when called with the pool), swallowed on
 * failure. A chart write must NEVER fail the game action it describes.
 *
 * `opts.control` (arrival / active scan / sweep — the sources that already
 * look at the sector's planets and ports): every sighting at
 * `opts.control.minDetail` or richer (default poi) also records enemy control
 * as seen by this viewer, inside the same savepoint.
 */
export async function recordChartSightings(
  conn: Conn,
  playerId: string,
  sightings: readonly ChartSightingAt[],
  source: string,
  opts: { control?: Omit<ChartViewer, "playerId"> & { minDetail?: ChartDetail } } = {}
): Promise<void> {
  if (sightings.length === 0) return;
  try {
    await conn.transaction(async (inner) => {
      const tx = inner as Tx;
      const withFacts = opts.control
        ? await withControl(tx, { playerId, galaxyId: opts.control.galaxyId, corpId: opts.control.corpId }, sightings, opts.control.minDetail)
        : sightings;
      await writeChartSightings(tx, playerId, withFacts);
    });
  } catch (err) {
    console.error(`sector_chart write failed (${source}, player ${playerId}) — game action unaffected`, err);
  }
}

/**
 * Arrival sighting (§3.1 "Visits" + §3.2): what the sector view is about to
 * show the captain — static facts, every out-link (the view lists neighbors),
 * POI counts and the sector's hazards (you are standing in them). Contacts
 * are left to the sweep that follows the arrival. `full`-equivalent detail.
 * Also enemy control as seen (control colouring), corp read in-transaction.
 */
export async function recordChartArrival(
  tx: Tx,
  input: { playerId: string; galaxyId: string; sectorNumber: number; now: Date; source: string }
): Promise<void> {
  const { playerId, galaxyId, sectorNumber, now } = input;
  let arrivalCorpId: string | null = null;
  const arrivalSightings = await (async (): Promise<ChartSightingAt[]> => {
      try {
        const inSector = (t: { galaxyId: unknown; sectorNumber: unknown }) =>
          and(eq(t.galaxyId as never, galaxyId), eq(t.sectorNumber as never, sectorNumber));
        const [[sector], linkRows, [portCount], [planetCount], [landmarkCount], [postCount], hazardRows, [viewer]] = await Promise.all([
          tx
            .select({ region: sectors.region, territory: sectors.territory, gridX: sectors.gridX, gridY: sectors.gridY })
            .from(sectors)
            .where(and(eq(sectors.galaxyId, galaxyId), eq(sectors.number, sectorNumber)))
            .limit(1),
          tx
            .select({ toSector: sectorLinks.toSector })
            .from(sectorLinks)
            .where(and(eq(sectorLinks.galaxyId, galaxyId), eq(sectorLinks.fromSector, sectorNumber))),
          tx.select({ n: sql<number>`count(*)::int` }).from(ports).where(inSector(ports)),
          tx.select({ n: sql<number>`count(*)::int` }).from(planets).where(inSector(planets)),
          tx.select({ n: sql<number>`count(*)::int` }).from(landmarks).where(inSector(landmarks)),
          tx
            .select({ n: sql<number>`count(*)::int` })
            .from(tradingPosts)
            .innerJoin(planets, eq(planets.id, tradingPosts.planetId))
            .where(inSector(planets)),
          tx.select({ hazardType: sql<string>`hazard_type` }).from(sql`hazards`).where(sql`galaxy_id = ${galaxyId} and sector_number = ${sectorNumber}`),
          // Corp AT sighting time — the enemy-control count is relative to it.
          tx.select({ corpId: players.corpId }).from(players).where(eq(players.id, playerId)).limit(1),
        ]);
        arrivalCorpId = viewer?.corpId ?? null;
        if (!sector) return [];
        return [
          {
            sectorNumber,
            detail: "full",
            seenAt: now.toISOString(),
            region: sector.region,
            territory: sector.territory,
            gridX: sector.gridX,
            gridY: sector.gridY,
            links: linkRows.map((l) => l.toSector),
            poi: { ports: portCount?.n ?? 0, tradingPosts: postCount?.n ?? 0, planets: planetCount?.n ?? 0, landmarks: landmarkCount?.n ?? 0 },
            hazards: [...new Set(hazardRows.map((h) => h.hazardType))].sort(),
          },
        ];
      } catch (err) {
        console.error(`sector_chart arrival facts failed (${input.source}) — game action unaffected`, err);
        return [];
      }
    })();
  // The arrival looked at the sector's planets and ports: record enemy
  // control as seen, relative to the captain's corp right now.
  await recordChartSightings(tx, playerId, arrivalSightings, input.source, { control: { galaxyId, corpId: arrivalCorpId } });
}

/** One port's prices as a procedure just showed them (leg 5). */
export interface ShownPortPrices {
  sectorNumber: number;
  portId: string;
  /** Per commodity; a side left `undefined` was not shown and keeps the remembered value. */
  commodities: Record<string, { buy?: number | null; sell?: number | null }>;
}

/**
 * Price memory (§3.2 / §4 L3 / §9 Q4, E11 leg 5): store EXACTLY the prices a
 * procedure just showed the captain — the quote sheet, a lot quote, a trade's
 * price, the Exchange Price Board — into their chart, one batched,
 * best-effort write. Every caller shows prices only for sectors the captain
 * has visited (docked in it, or the board's visited-only list), so the row
 * also carries the static facts the sector view already showed; the sighting
 * resolves at `empty` — exactly what the chart read reports for a
 * visited-only row — so a price write never raises a sector's resolution or
 * moves its `seenAt`. `pricesAt` moves instead, which is what `since` keys on.
 */
export async function recordChartPrices(
  conn: Conn,
  input: { playerId: string; galaxyId: string; now: Date; source: string; ports: readonly ShownPortPrices[] }
): Promise<void> {
  if (input.ports.length === 0) return;
  const at = input.now.toISOString();
  const bySector = new Map<number, ChartPriceSighting>();
  for (const p of input.ports) {
    const prices = bySector.get(p.sectorNumber) ?? {};
    prices[p.portId] = Object.fromEntries(Object.entries(p.commodities).map(([commodity, quote]) => [commodity, { ...quote, at }]));
    bySector.set(p.sectorNumber, prices);
  }
  try {
    // One savepoint around the facts read AND the write: a failure anywhere
    // rolls back to it and never poisons the caller's transaction.
    await conn.transaction(async (inner) => {
      const tx = inner as Tx;
      const statics = await tx
        .select({ number: sectors.number, region: sectors.region, territory: sectors.territory, gridX: sectors.gridX, gridY: sectors.gridY })
        .from(sectors)
        .where(and(eq(sectors.galaxyId, input.galaxyId), inArray(sectors.number, [...bySector.keys()])));
      const staticBy = new Map(statics.map((s) => [s.number, s]));
      await writeChartSightings(
        tx,
        input.playerId,
        [...bySector].map(([sectorNumber, prices]) => {
          const s = staticBy.get(sectorNumber);
          return {
            sectorNumber,
            detail: "empty" as const,
            seenAt: at,
            ...(s ? { region: s.region, territory: s.territory, gridX: s.gridX, gridY: s.gridY } : {}),
            prices,
          };
        })
      );
    });
  } catch (err) {
    console.error(`sector_chart price write failed (${input.source}, player ${input.playerId}) — game action unaffected`, err);
  }
}

// ---------------------------------------------------------------------------
// §7 nav.chart — the paged, masked read
// ---------------------------------------------------------------------------

/** Opaque page cursor: the series' pinned upper bound + the keyset position. */
interface ChartCursor {
  /** ISO — the first page's asOf; every page of the series stops here. */
  asOf: string;
  /** Postgres text form of the last row's changed_at (microsecond-exact round trip). */
  at: string;
  /** The last row's sector number (tie-breaker). */
  sector: number;
}

export class ChartCursorError extends Error {}

export function encodeChartCursor(c: ChartCursor): string {
  return Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
}

export function decodeChartCursor(raw: string): ChartCursor {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<ChartCursor>;
    if (
      typeof parsed.asOf !== "string" ||
      Number.isNaN(Date.parse(parsed.asOf)) ||
      typeof parsed.at !== "string" ||
      typeof parsed.sector !== "number" ||
      !Number.isInteger(parsed.sector)
    ) {
      throw new ChartCursorError("Malformed chart cursor");
    }
    return { asOf: parsed.asOf, at: parsed.at, sector: parsed.sector };
  } catch (err) {
    if (err instanceof ChartCursorError) throw err;
    throw new ChartCursorError("Malformed chart cursor");
  }
}

/**
 * The raw page row. Raw `execute` hands back driver-level values (timestamps
 * and arrays as text), so the SQL projects timestamps as epoch milliseconds
 * and arrays through to_jsonb — only the cursor keeps the text timestamp.
 */
interface PageRow {
  n: number;
  changed_at_text: string;
  detail: string | null;
  seen_ms: number | null;
  region: string | null;
  territory: string | null;
  grid_x: number | null;
  grid_y: number | null;
  links: number[] | null;
  poi: ChartRow["poi"];
  live: ChartRow["live"];
  hazards: string[] | null;
  deployables: ChartRow["deployables"] | null;
  prices: ChartRow["prices"];
  control: ChartRow["control"];
  visited: boolean;
  visit_count: number | null;
  visited_ms: number | null;
  favorite: boolean | null;
  favorite_tag: string | null;
  has_note: boolean | null;
}

const msToIso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

export interface ChartPageResult {
  sectors: ChartSector[];
  nextCursor: string | null;
  asOf: Date;
  me: { sector: number; gridX: number | null; gridY: number | null };
}

/**
 * One page of the captain's chart. Order: changed_at desc, sector asc, where
 * changed_at = greatest(seen_at, prices_at, control.at, updated_at, last_visited_at) —
 * `updated_at` is the trigger-maintained revision stamp (#589) so a server-side
 * CLEAR (which moves the other stamps backwards) still re-ships. Keyset paging pinned to the
 * first page's asOf so a row touched mid-series neither repeats nor vanishes —
 * it shows up in the next `since` refresh instead. `since` filters on the same
 * changed_at. All timestamps are the transaction's clock.
 */
export async function chartPage(
  db: Db,
  player: { id: string; galaxyId: string; sectorNumber: number; corpId: string | null },
  input: { since?: Date | undefined; cursor?: ChartCursor | undefined; pageSize: number }
): Promise<ChartPageResult> {
  return db.transaction(async (tx) => {
    const [clock] = (await tx.execute(sql`select (extract(epoch from now()) * 1000)::float8 as now_ms`)) as unknown as Array<{ now_ms: number }>;
    const txNow = clock ? new Date(clock.now_ms) : new Date();
    const asOf = input.cursor ? new Date(input.cursor.asOf) : txNow;

    const [visitedNumbers, chartedNumbers, [here]] = await Promise.all([
      tx.select({ n: sectorVisits.sectorNumber }).from(sectorVisits).where(eq(sectorVisits.playerId, player.id)),
      tx.select({ n: sectorChart.sectorNumber }).from(sectorChart).where(eq(sectorChart.playerId, player.id)),
      tx
        .select({ gridX: sectors.gridX, gridY: sectors.gridY })
        .from(sectors)
        .where(and(eq(sectors.galaxyId, player.galaxyId), eq(sectors.number, player.sectorNumber)))
        .limit(1),
    ]);
    // §8: THE known set — the only sector numbers this response may ever carry.
    const known = new Set<number>([...visitedNumbers.map((r) => r.n), ...chartedNumbers.map((r) => r.n)]);

    // Raw-SQL parameters go over as text: ISO in, explicit timestamptz cast.
    const conditions = [sql`k.changed_at <= ${asOf.toISOString()}::timestamptz`];
    if (input.since) conditions.push(sql`k.changed_at > ${input.since.toISOString()}::timestamptz`);
    if (input.cursor) {
      conditions.push(
        sql`(k.changed_at < ${input.cursor.at}::timestamptz or (k.changed_at = ${input.cursor.at}::timestamptz and k.n > ${input.cursor.sector}))`
      );
    }
    const rows = (await tx.execute(sql`
      with c as (select * from sector_chart where player_id = ${player.id}),
           v as (select * from sector_visits where player_id = ${player.id}),
           k as (
             select coalesce(c.sector_number, v.sector_number) as n,
                    greatest(c.seen_at, c.prices_at, (c.control->>'at')::timestamptz, c.updated_at, v.last_visited_at) as changed_at,
                    c.detail, c.seen_at, c.region, c.territory, c.grid_x, c.grid_y, c.links, c.poi, c.live, c.hazards, c.deployables, c.prices, c.control,
                    (v.player_id is not null) as visited, v.visit_count, v.last_visited_at, v.favorite, v.favorite_tag,
                    (v.note is not null and v.note <> '') as has_note
             from c full outer join v on v.sector_number = c.sector_number
           )
      select k.n, k.changed_at::text as changed_at_text, k.detail,
             (extract(epoch from k.seen_at) * 1000)::float8 as seen_ms,
             k.region, k.territory, k.grid_x, k.grid_y,
             to_jsonb(k.links) as links, k.poi, k.live, to_jsonb(k.hazards) as hazards, k.deployables, k.prices, k.control,
             k.visited, k.visit_count,
             (extract(epoch from k.last_visited_at) * 1000)::float8 as visited_ms,
             k.favorite, k.favorite_tag, k.has_note
      from k
      where ${sql.join(conditions, sql` and `)}
      order by k.changed_at desc, k.n asc
      limit ${input.pageSize + 1}
    `)) as unknown as PageRow[];

    const hasMore = rows.length > input.pageSize;
    const page = hasMore ? rows.slice(0, input.pageSize) : rows;
    const numbers = page.map((r) => r.n);

    // The sectors table feeds (a) static facts for visited-only rows, which
    // have no chart row to copy them from, and (b) the bestowed name — both
    // handed out ONLY where the captain was shown them (see the mapping below).
    const [staticRows, linkRows, planetRows, portRows, deployableRows, limpetRows, beaconRows] = numbers.length
      ? await Promise.all([
          tx
            .select({ number: sectors.number, region: sectors.region, territory: sectors.territory, gridX: sectors.gridX, gridY: sectors.gridY, playerName: sectors.playerName })
            .from(sectors)
            .where(and(eq(sectors.galaxyId, player.galaxyId), inArray(sectors.number, numbers))),
          tx
            .select({ from: sectorLinks.fromSector, to: sectorLinks.toSector })
            .from(sectorLinks)
            .where(and(eq(sectorLinks.galaxyId, player.galaxyId), inArray(sectorLinks.fromSector, numbers))),
          tx
            .select({ sectorNumber: planets.sectorNumber, ownerPlayerId: planets.ownerPlayerId, ownerCorpId: players.corpId })
            .from(planets)
            .innerJoin(players, eq(players.id, planets.ownerPlayerId))
            .where(and(eq(planets.galaxyId, player.galaxyId), inArray(planets.sectorNumber, numbers))),
          tx
            .select({ sectorNumber: ports.sectorNumber, ownerCorpId: ports.ownerCorpId, capturedByPlayerId: ports.capturedByPlayerId })
            .from(ports)
            .where(and(eq(ports.galaxyId, player.galaxyId), inArray(ports.sectorNumber, numbers), eq(ports.destroyed, false))),
          // The captain's OWN units (control colouring) — owner-filtered, so
          // nobody else's deployables are ever read, let alone revealed.
          tx
            .select({ sectorNumber: deployables.sectorNumber, n: sql<number>`coalesce(sum(${deployables.quantity}), 0)::int` })
            .from(deployables)
            .where(
              and(
                eq(deployables.galaxyId, player.galaxyId),
                eq(deployables.ownerPlayerId, player.id),
                inArray(deployables.sectorNumber, numbers),
                or(isNull(deployables.expiresAt), gt(deployables.expiresAt, asOf))
              )
            )
            .groupBy(deployables.sectorNumber),
          tx
            .select({ sectorNumber: limpets.plantedSector, n: sql<number>`count(*)::int` })
            .from(limpets)
            .where(
              and(
                eq(limpets.galaxyId, player.galaxyId),
                eq(limpets.ownerPlayerId, player.id),
                eq(limpets.state, "planted"),
                inArray(limpets.plantedSector, numbers)
              )
            )
            .groupBy(limpets.plantedSector),
          tx
            .select({ sectorNumber: navBeacons.sectorNumber, n: sql<number>`count(*)::int` })
            .from(navBeacons)
            .where(and(eq(navBeacons.galaxyId, player.galaxyId), eq(navBeacons.playerId, player.id), inArray(navBeacons.sectorNumber, numbers)))
            .groupBy(navBeacons.sectorNumber),
        ])
      : [[], [], [], [], [], [], []];

    const staticBy = new Map(staticRows.map((s) => [s.number, s]));
    const liveLinks = new Map<number, number[]>();
    for (const l of linkRows) liveLinks.set(l.from, [...(liveLinks.get(l.from) ?? []), l.to]);
    const owned = new Map<number, number>();
    const corp = new Map<number, number>();
    for (const p of planetRows) {
      if (p.ownerPlayerId === player.id) owned.set(p.sectorNumber, (owned.get(p.sectorNumber) ?? 0) + 1);
      else if (player.corpId && p.ownerCorpId === player.corpId) corp.set(p.sectorNumber, (corp.get(p.sectorNumber) ?? 0) + 1);
    }
    const held = new Map<number, number>();
    const corpHeld = new Map<number, number>();
    for (const p of portRows) {
      const mine = p.capturedByPlayerId === player.id || (!!player.corpId && p.ownerCorpId === player.corpId);
      if (mine) held.set(p.sectorNumber, (held.get(p.sectorNumber) ?? 0) + 1);
      // corpPortsHeld ⊆ portsHeld: the corp's hold a corpmate (not this captain) took.
      if (mine && p.capturedByPlayerId !== player.id) corpHeld.set(p.sectorNumber, (corpHeld.get(p.sectorNumber) ?? 0) + 1);
    }
    // Port names for the price memory (switch PR #574): names are static and
    // the captain quoted these very ports, so naming them reveals nothing new.
    // Only uuid-shaped keys reach the query (the jsonb is ours, but cheap to guard).
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const pricedPortIds = [...new Set(page.flatMap((r) => Object.keys(r.prices ?? {})))].filter((id) => UUID.test(id));
    const nameRows = pricedPortIds.length
      ? await tx
          .select({ id: ports.id, name: ports.name })
          .from(ports)
          .where(and(eq(ports.galaxyId, player.galaxyId), inArray(ports.id, pricedPortIds)))
      : [];
    const portNameBy = new Map(nameRows.map((p) => [p.id, p.name]));
    const myUnits = new Map<number, number>();
    for (const r of [...deployableRows, ...limpetRows, ...beaconRows]) myUnits.set(r.sectorNumber, (myUnits.get(r.sectorNumber) ?? 0) + r.n);

    const sectorsOut: ChartSector[] = page.map((r) => {
      const detail = (r.detail ?? "empty") as ChartDetail;
      const isGhostOnly = detail === "ghost" && !r.visited;
      const fromTable = staticBy.get(r.n);
      // Static facts from the table only for VISITED rows (the sector view
      // showed them); a sweep-only row carries what the sweep copied, a bare
      // ghost carries nothing.
      const fallback = r.visited ? fromTable : undefined;
      // The bestowed name was shown in the sector view (visited) and on every
      // active scan result; the passive sweep never shows it.
      const name = r.visited || detail === "scan" ? (fromTable?.playerName ?? null) : null;
      // §8 masking: both ends known, never for a bare ghost contact.
      const links = isGhostOnly
        ? []
        : [...new Set([...(r.links ?? []), ...(liveLinks.get(r.n) ?? [])])].filter((n) => n !== r.n && known.has(n)).sort((a, b) => a - b);
      return {
        number: r.n,
        detail,
        seenAt: msToIso(r.seen_ms),
        region: r.region ?? fallback?.region ?? null,
        territory: r.territory ?? fallback?.territory ?? null,
        gridX: r.grid_x ?? fallback?.gridX ?? null,
        gridY: r.grid_y ?? fallback?.gridY ?? null,
        links,
        poi: r.poi ?? null,
        live: r.live ?? null,
        hazards: r.hazards ?? [],
        deployables: r.deployables ?? [],
        prices: r.prices ?? null,
        // Omitted (not `{}`) when nothing is priced — keeps the §8 page budget.
        ...(() => {
          const named = Object.keys(r.prices ?? {}).flatMap((id) => {
            const name = portNameBy.get(id);
            return name === undefined ? [] : [[id, name] as const];
          });
          return named.length ? { portNames: Object.fromEntries(named) } : {};
        })(),
        visited: r.visited,
        visitCount: r.visit_count ?? 0,
        lastVisitedAt: msToIso(r.visited_ms),
        favorite: r.favorite ?? false,
        favoriteTag: r.favorite_tag ?? null,
        hasNote: r.has_note ?? false,
        ownedPlanets: owned.get(r.n) ?? 0,
        corpPlanets: corp.get(r.n) ?? 0,
        portsHeld: held.get(r.n) ?? 0,
        corpPortsHeld: corpHeld.get(r.n) ?? 0,
        myDeployables: myUnits.get(r.n) ?? 0,
        // As last seen at poi+ by THIS captain (rows are per captain) — never live.
        enemyControl: r.control ? { planets: r.control.enemyPlanets, ports: r.control.enemyPorts, at: r.control.at } : null,
        name,
      };
    });

    const last = page[page.length - 1];
    const nextCursor =
      hasMore && last ? encodeChartCursor({ asOf: asOf.toISOString(), at: last.changed_at_text, sector: last.n }) : null;
    return {
      sectors: sectorsOut,
      nextCursor,
      asOf,
      me: { sector: player.sectorNumber, gridX: here?.gridX ?? null, gridY: here?.gridY ?? null },
    };
  });
}
