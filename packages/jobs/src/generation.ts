/**
 * Generation runner — plan §2.5. Executes versioned passes over a galaxy:
 * each pass writes in ONE transaction with post-pass validation inside it,
 * then records the galaxy_passes ledger row (pass, version, seed, params,
 * row counts). Deterministic: pass seeds derive from the galaxy seed + pass
 * name, so a ledger row is enough to replay or reason about any galaxy.
 *
 * World patches = applyPass on a live galaxy (M1 acceptance). Fix passes may
 * rerun; content passes are additive.
 *
 * Lives in apps/game for now; extracts to a shared package when the worker
 * needs bulk generation jobs (S1.5 — plan calls for COPY there).
 */
import { and, eq, inArray, isNull, lt, or, sql as dsql } from "drizzle-orm";
import {
  galaxies,
  galaxyPasses,
  hazards,
  landmarks,
  npcs,
  planets,
  ports,
  portStock,
  sectorLinks,
  sectors,
  wormholes,
  seasons,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_HAZARDS_PARAMS,
  DEFAULT_LANDMARKS_PARAMS,
  DEFAULT_NAMED_NPC_PARAMS,
  DEFAULT_NAMED_NPC_PARAMS_V2,
  DEFAULT_PLANETS_PARAMS,
  DEFAULT_PORTS_PARAMS,
  DEFAULT_TOPOLOGY_PARAMS,
  DEFAULT_TOPOLOGY_PARAMS_V3,
  DEFAULT_WORMHOLE_PARAMS,
  hashSeed,
  hazardsPass,
  landmarksPass,
  namedNpcPass,
  namedNpcPassV2,
  planetsPass,
  portsPass,
  portsPassV2,
  findDirectionalTraps,
  stitchDirectionalTraps,
  topologyPass,
  topologyPassV3,
  topologyPassV4,
  validateNamedNpcRoster,
  validateTopologyParamsV3,
  wormholePass,
  type GeneratedSector,
  type MarketCatalog,
  type NamedNpcSpec,
} from "@bbs/domain";

export class GenerationError extends Error {}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const CHUNK = 500;
async function chunkInsert<T>(insert: (rows: T[]) => Promise<unknown>, rows: T[]): Promise<void> {
  for (let i = 0; i < rows.length; i += CHUNK) await insert(rows.slice(i, i + CHUNK));
}

async function loadSectors(tx: Tx, galaxyId: string): Promise<GeneratedSector[]> {
  const rows = await tx.select().from(sectors).where(eq(sectors.galaxyId, galaxyId));
  return rows.map((r) => ({
    number: r.number,
    gridX: r.gridX,
    gridY: r.gridY,
    region: r.region,
    territory: r.territory,
    safeZone: r.safeZone,
  }));
}

/** BFS reachability from sector 0 — the topology invariant. */
function assertConnected(sectorNumbers: number[], links: Array<{ fromSector: number; toSector: number }>): void {
  const adjacency = new Map<number, number[]>();
  for (const l of links) {
    adjacency.set(l.fromSector, [...(adjacency.get(l.fromSector) ?? []), l.toSector]);
    adjacency.set(l.toSector, [...(adjacency.get(l.toSector) ?? []), l.fromSector]); // reachability ignores direction
  }
  const seen = new Set([0]);
  const queue = [0];
  while (queue.length) {
    for (const next of adjacency.get(queue.shift()!) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  const unreachable = sectorNumbers.filter((n) => !seen.has(n));
  if (unreachable.length > 0) {
    throw new GenerationError(`topology validation: ${unreachable.length} unreachable sectors (e.g. ${unreachable[0]})`);
  }
}

/**
 * Directional invariant (2026-08-23, the Lucifer bug): the undirected check
 * above blesses sectors whose only edges are inbound one-ways — players who
 * route or scatter in can never leave. Topology v4 and the topology_stitch
 * fix pass validate against THIS: every sector must have a directed path to
 * sector 0 AND from it. Old pass versions keep the undirected check so their
 * ledgers stay replayable.
 */
function assertStronglyConnected(sectorNumbers: number[], links: Array<{ fromSector: number; toSector: number }>): void {
  const { cannotReachZero, unreachableFromZero } = findDirectionalTraps(sectorNumbers, links);
  if (cannotReachZero.length > 0) {
    throw new GenerationError(
      `topology validation: ${cannotReachZero.length} trap sectors with no route back to sector 0 (e.g. ${cannotReachZero[0]})`
    );
  }
  if (unreachableFromZero.length > 0) {
    throw new GenerationError(
      `topology validation: ${unreachableFromZero.length} sectors unreachable from sector 0 (e.g. ${unreachableFromZero[0]})`
    );
  }
}

export interface PassContext {
  market: MarketCatalog;
}

/** One pass application: write + validate + ledger, all in one tx. */
export async function applyPass(
  db: Db,
  galaxyId: string,
  pass: string,
  version: string,
  params: Record<string, unknown>,
  context: PassContext,
  appliedBy = "system"
): Promise<{ rowCounts: Record<string, number> }> {
  return db.transaction(async (tx) => {
    const [galaxy] = await tx.select().from(galaxies).where(eq(galaxies.id, galaxyId)).for("update");
    if (!galaxy) throw new GenerationError(`no such galaxy ${galaxyId}`);
    const seed = hashSeed(galaxy.seed, pass, version);
    const rowCounts: Record<string, number> = {};

    if (pass === "topology") {
      // Versioned like named_npcs: v1/v2 = random-parent backbone (live
      // galaxies), v3 = grid-adjacency fabric + territory-v2 pirate band,
      // v4 = v3 + the directional escape guarantee (no trap sectors).
      if (version === "v4") {
        const p = { ...DEFAULT_TOPOLOGY_PARAMS_V3, sectorCount: galaxy.sectorCount, ...params };
        const paramErrors = validateTopologyParamsV3(p);
        if (paramErrors.length > 0) throw new GenerationError(paramErrors.join("\n"));
        const result = topologyPassV4(seed, p);
        assertStronglyConnected(result.sectors.map((r) => r.number), result.links); // validate BEFORE writing
        await chunkInsert((batch) => tx.insert(sectors).values(batch), result.sectors.map((r) => ({ galaxyId, ...r })));
        await chunkInsert((batch) => tx.insert(sectorLinks).values(batch), result.links.map((l) => ({ galaxyId, ...l })));
        rowCounts.sectors = result.sectors.length;
        rowCounts.links = result.links.length;
        rowCounts.federationHighways = result.federationHighways.length;
        rowCounts.smugglingRoutes = result.smugglingRoutes.length;
        rowCounts.connectivityStitches = result.connectivityStitches.length;
        rowCounts.directionalStitches = result.directionalStitches.length;
      } else if (version === "v3") {
        const p = { ...DEFAULT_TOPOLOGY_PARAMS_V3, sectorCount: galaxy.sectorCount, ...params };
        const paramErrors = validateTopologyParamsV3(p);
        if (paramErrors.length > 0) throw new GenerationError(paramErrors.join("\n"));
        const result = topologyPassV3(seed, p);
        assertConnected(result.sectors.map((r) => r.number), result.links); // validate BEFORE writing
        await chunkInsert((batch) => tx.insert(sectors).values(batch), result.sectors.map((r) => ({ galaxyId, ...r })));
        await chunkInsert((batch) => tx.insert(sectorLinks).values(batch), result.links.map((l) => ({ galaxyId, ...l })));
        rowCounts.sectors = result.sectors.length;
        rowCounts.links = result.links.length;
        rowCounts.federationHighways = result.federationHighways.length;
        rowCounts.smugglingRoutes = result.smugglingRoutes.length;
        rowCounts.connectivityStitches = result.connectivityStitches.length;
      } else {
        const p = { ...DEFAULT_TOPOLOGY_PARAMS, sectorCount: galaxy.sectorCount, ...params };
        const { sectors: rows, links } = topologyPass(seed, p);
        assertConnected(rows.map((r) => r.number), links); // validate BEFORE writing
        await chunkInsert((batch) => tx.insert(sectors).values(batch), rows.map((r) => ({ galaxyId, ...r })));
        await chunkInsert((batch) => tx.insert(sectorLinks).values(batch), links.map((l) => ({ galaxyId, ...l })));
        rowCounts.sectors = rows.length;
        rowCounts.links = links.length;
      }
    } else if (pass === "topology_stitch") {
      // FIX PASS (world patch, 2026-08-23 — the Lucifer bug): repair
      // directional trap sectors on a LIVE galaxy. Reads the current graph,
      // stitches every sector that cannot reach (or be reached from) sector 0
      // with a bidirectional link to its nearest healthy sector, and writes
      // only the additions. Idempotent — a healthy galaxy adds zero rows.
      const sectorRows = await tx
        .select({ number: sectors.number, gridX: sectors.gridX, gridY: sectors.gridY })
        .from(sectors)
        .where(eq(sectors.galaxyId, galaxyId));
      if (sectorRows.length === 0) throw new GenerationError("topology_stitch: galaxy has no sectors");
      const linkRows = await tx
        .select({ fromSector: sectorLinks.fromSector, toSector: sectorLinks.toSector })
        .from(sectorLinks)
        .where(eq(sectorLinks.galaxyId, galaxyId));
      const before = findDirectionalTraps(sectorRows.map((s) => s.number), linkRows);
      const stitches = stitchDirectionalTraps(sectorRows, linkRows);
      assertStronglyConnected(sectorRows.map((s) => s.number), [...linkRows, ...stitches]); // validate BEFORE writing
      if (stitches.length > 0) {
        await tx.insert(sectorLinks).values(stitches.map((l) => ({ galaxyId, ...l })));
      }
      rowCounts.trapSectors = before.cannotReachZero.length;
      rowCounts.orphanSectors = before.unreachableFromZero.length;
      rowCounts.directionalStitches = stitches.length;
    } else if (pass === "wormholes") {
      const rows = wormholePass(seed, { ...DEFAULT_WORMHOLE_PARAMS, ...params }, await loadSectors(tx, galaxyId));
      if (rows.length > 0) await tx.insert(wormholes).values(rows.map((w) => ({ galaxyId, ...w })));
      rowCounts.wormholes = rows.length;
    } else if (pass === "ports") {
      // v1 = stardock + region scatter (live galaxies); v2 = territory-correct
      // pools + the three starports (walkthrough items 8/9/12/21).
      const sectorRows = await loadSectors(tx, galaxyId);
      const generated =
        version === "v2"
          ? portsPassV2(seed, { ...DEFAULT_PORTS_PARAMS, ...params }, sectorRows, context.market)
          : portsPass(seed, { ...DEFAULT_PORTS_PARAMS, ...params }, sectorRows, context.market);
      if (generated.filter((g) => g.archetype === "stardock").length !== 1) {
        throw new GenerationError("ports validation: exactly one stardock capital required");
      }
      if (version === "v2") {
        // The starport contract: exactly one of each, territory-correct pools.
        for (const starport of ["pirate_haven", "merchant_exchange"]) {
          if (generated.filter((g) => g.archetype === starport).length !== 1) {
            throw new GenerationError(`ports validation: exactly one ${starport} starport required`);
          }
        }
        const territoryOf = new Map(sectorRows.map((s) => [s.number, s.territory]));
        const regionOf = new Map(sectorRows.map((s) => [s.number, s.region]));
        const hasPirateBand = sectorRows.some((s) => s.territory === "pirate");
        for (const g of generated) {
          const territory = territoryOf.get(g.sectorNumber);
          const region = regionOf.get(g.sectorNumber);
          if (g.archetype === "blackmarket" && territory !== "pirate") {
            throw new GenerationError(`ports validation: blackmarket outside pirate territory (sector ${g.sectorNumber})`);
          }
          if (g.archetype === "pirate_haven" && hasPirateBand && territory !== "pirate") {
            throw new GenerationError(`ports validation: pirate_haven outside the pirate band (sector ${g.sectorNumber})`);
          }
          if (
            territory === "pirate" &&
            !["pirate", "blackmarket", "pirate_haven"].includes(g.archetype)
          ) {
            throw new GenerationError(
              `ports validation: lawful port ${g.archetype} inside pirate territory (sector ${g.sectorNumber})`
            );
          }
          if (
            g.archetype === "pirate" &&
            territory !== "pirate" &&
            !(territory === "unincorporated" && (region === "outer" || region === "outer_rim"))
          ) {
            throw new GenerationError(`ports validation: pirate base outside pirate/outer space (sector ${g.sectorNumber})`);
          }
        }
      }
      for (const g of generated) {
        const [port] = await tx
          .insert(ports)
          .values({ galaxyId, sectorNumber: g.sectorNumber, name: g.name, archetype: g.archetype })
          .returning();
        await tx.insert(portStock).values(g.stock.map((s) => ({ portId: port!.id, ...s })));
      }
      rowCounts.ports = generated.length;
    } else if (pass === "planets") {
      const rows = planetsPass(seed, { ...DEFAULT_PLANETS_PARAMS, ...params }, await loadSectors(tx, galaxyId));
      await chunkInsert((batch) => tx.insert(planets).values(batch), rows.map((r) => ({ galaxyId, ...r })));
      rowCounts.planets = rows.length;
    } else if (pass === "hazards") {
      const rows = hazardsPass(seed, { ...DEFAULT_HAZARDS_PARAMS, ...params }, await loadSectors(tx, galaxyId));
      if (rows.length > 0) await tx.insert(hazards).values(rows.map((r) => ({ galaxyId, ...r })));
      rowCounts.hazards = rows.length;
    } else if (pass === "named_npcs") {
      // Versioned like topology: live galaxies keep v1 (counts-based roster);
      // v2 is the living-world roster (5+5, titles, roam bands, behavior).
      if (version === "v1") {
        const rows = namedNpcPass(seed, { ...DEFAULT_NAMED_NPC_PARAMS, ...params }, await loadSectors(tx, galaxyId));
        if (rows.length > 0) await tx.insert(npcs).values(rows.map((r) => ({ galaxyId, named: true, ...r })));
        rowCounts.npcs = rows.length;
      } else {
        const p = { ...DEFAULT_NAMED_NPC_PARAMS_V2, ...params } as { roster: NamedNpcSpec[] };
        const rosterErrors = validateNamedNpcRoster(p.roster);
        if (rosterErrors.length > 0) throw new GenerationError(rosterErrors.join("\n"));
        const rows = namedNpcPassV2(seed, p, await loadSectors(tx, galaxyId));
        if (rows.length > 0) await tx.insert(npcs).values(rows.map((r) => ({ galaxyId, named: true, ...r })));
        rowCounts.npcs = rows.length;
      }
    } else if (pass === "landmarks") {
      const rows = landmarksPass(seed, { ...DEFAULT_LANDMARKS_PARAMS, ...params }, await loadSectors(tx, galaxyId));
      if (rows.length > 0) await tx.insert(landmarks).values(rows.map((r) => ({ galaxyId, ...r })));
      rowCounts.landmarks = rows.length;
    } else {
      throw new GenerationError(`unknown pass: ${pass}`);
    }

    // Cross-pass invariant: every placed thing sits on a real sector.
    const sectorNumbers = new Set((await loadSectors(tx, galaxyId)).map((s) => s.number));
    for (const [table, column] of [
      [ports, ports.sectorNumber],
      [planets, planets.sectorNumber],
      [landmarks, landmarks.sectorNumber],
      [hazards, hazards.sectorNumber],
    ] as const) {
      const rows = await tx
        .select({ n: column })
        .from(table as never)
        .where(eq((table as typeof ports).galaxyId, galaxyId));
      for (const row of rows as Array<{ n: number }>) {
        if (!sectorNumbers.has(row.n)) throw new GenerationError(`placement validation: orphan row at sector ${row.n}`);
      }
    }

    await tx.insert(galaxyPasses).values({
      galaxyId,
      pass,
      version,
      seed: String(seed),
      params,
      status: "applied",
      rowCounts,
      appliedBy,
    });
    return { rowCounts };
  });
}

/**
 * Fix passes applied only as world patches on live galaxies — never part of
 * generation. topology_stitch: repair directional trap sectors (2026-08-23).
 */
export const PATCH_ONLY_PASSES: Array<{ pass: string; version: string }> = [{ pass: "topology_stitch", version: "v1" }];

export const STANDARD_PASS_SEQUENCE: Array<{ pass: string; version: string }> = [
  { pass: "topology", version: "v4" }, // v4: the v3 grid fabric + directional escape guarantee (no trap sectors)
  { pass: "wormholes", version: "v1" },
  { pass: "ports", version: "v2" }, // v2: territory-correct pools + the three starports
  { pass: "planets", version: "v1" },
  { pass: "hazards", version: "v1" },
  { pass: "named_npcs", version: "v2" }, // v2: living-world roster (5+5, roam bands, behavior flags)
  { pass: "landmarks", version: "v1" },
];

/** Full generation: create the galaxy row, run the standard sequence, activate. */
export async function generateGalaxy(
  db: Db,
  input: {
    id: string;
    name: string;
    seed: string;
    sectorCount: number;
    market: MarketCatalog;
    params?: Partial<Record<string, Record<string, unknown>>>;
    createdBy?: string;
  }
): Promise<{ passes: Array<{ pass: string; rowCounts: Record<string, number> }> }> {
  await db.insert(galaxies).values({
    id: input.id,
    name: input.name,
    seed: input.seed,
    sectorCount: input.sectorCount,
    status: "generating",
  });
  const results = [];
  for (const step of STANDARD_PASS_SEQUENCE) {
    const { rowCounts } = await applyPass(
      db,
      input.id,
      step.pass,
      step.version,
      input.params?.[step.pass] ?? {},
      { market: input.market },
      input.createdBy ?? "generator"
    );
    results.push({ pass: step.pass, rowCounts });
  }
  await db.update(galaxies).set({ status: "active" }).where(eq(galaxies.id, input.id));
  return { passes: results };
}

/** Ledger view for a galaxy (admin/world-patch surfaces read this). */
export async function passLedger(db: Db, galaxyId: string) {
  return db.select().from(galaxyPasses).where(eq(galaxyPasses.galaxyId, galaxyId)).orderBy(galaxyPasses.appliedAt);
}

/**
 * Resume a stuck generation (season ops): each pass commits its own tx +
 * ledger row, so a died request leaves a clean prefix. Run the passes the
 * ledger is missing, in sequence, then activate. Idempotent — resuming a
 * finished galaxy is a no-op.
 */
export async function resumeGeneration(
  db: Db,
  input: { galaxyId: string; market: MarketCatalog; createdBy?: string; onPass?: () => Promise<void> }
): Promise<{ ran: string[]; status: string }> {
  const [galaxy] = await db.select().from(galaxies).where(eq(galaxies.id, input.galaxyId)).limit(1);
  if (!galaxy) throw new GenerationError("Galaxy not found");
  if (galaxy.status !== "generating") return { ran: [], status: galaxy.status };
  const done = new Set((await passLedger(db, input.galaxyId)).filter((r) => r.status === "applied").map((r) => r.pass));
  const ran: string[] = [];
  for (const step of STANDARD_PASS_SEQUENCE) {
    if (done.has(step.pass)) continue;
    await applyPass(db, input.galaxyId, step.pass, step.version, {}, { market: input.market }, input.createdBy ?? "resume");
    ran.push(step.pass);
    await input.onPass?.();
  }
  await db.update(galaxies).set({ status: "active" }).where(eq(galaxies.id, input.galaxyId));
  // Open the season with the world — EVERY resume path (admin button, worker
  // sweep) must flip it, so it lives here, not in the callers. A season left
  // 'creating' after its galaxy went active is invisible to the app forever.
  await db
    .update(seasons)
    .set({ status: "active" })
    .where(and(eq(seasons.galaxyId, input.galaxyId), eq(seasons.status, "creating")));
  return { ran, status: "active" };
}

/**
 * "This galaxy has a season waiting on it" — the mark of a deferred create
 * (see `deferredSkipsWait`). Raw SQL with its own alias: inside a WHERE,
 * drizzle renders `galaxies.id` qualified, so the subquery is correlated.
 */
const HAS_CREATING_SEASON = dsql`exists (select 1 from seasons ds where ds.galaxy_id = ${galaxies.id} and ds.status = 'creating')`;

/**
 * Worker sweep (worker generation): pick up galaxies stuck in 'generating'
 * — a deferred create, or a died in-request one — claim them atomically
 * (10-min lease on generation_claimed_at, refreshed after every pass so a
 * slow 50k pass keeps its claim), run the missing passes, then open the
 * season. Runs on every scheduler ping; concurrent workers race on the
 * claim UPDATE and exactly one wins.
 */
export async function resumeStuckGenerations(
  db: Db,
  opts: {
    marketFor: (galaxyId: string) => Promise<MarketCatalog>;
    /** Don't touch galaxies newer than this — their create request may still be running. */
    minAgeMs?: number;
    /**
     * Skip that wait for a DEFERRED create (self-hosted worker only; the
     * hosted worker leaves it unset and nothing changes for it).
     *
     * The wait protects an in-request build: `season.create` at or under the
     * inline ceiling generates the world inside the request, and a sweep that
     * claimed that galaxy would run the same passes beside it. A deferred
     * create is different — its request inserts the galaxy shell and the
     * season row and returns; nothing in it ever touches the world. The two
     * are told apart by the season row: only a deferred create has one in
     * `creating` while its galaxy is `generating` (an in-request build inserts
     * its season afterwards, already `active`; a build that died has none).
     * What the request still does after inserting that row is seed event rows
     * and write the audit row, neither of which reads the world.
     */
    deferredSkipsWait?: boolean;
    /** Restrict the sweep (tests; ops). Omit = every stuck galaxy. */
    galaxyIds?: string[];
    onResumed?: (galaxyId: string, ran: string[]) => void;
    onError?: (galaxyId: string, err: unknown) => void;
  },
  now = new Date()
): Promise<{ resumed: string[] }> {
  const minAge = opts.minAgeMs ?? 3 * 60_000;
  const candidates = await db
    .select({ id: galaxies.id })
    .from(galaxies)
    .where(
      and(
        eq(galaxies.status, "generating"),
        // minAge 0 = no age filter (tests): clock skew between app and DB
        // makes a just-inserted row "newer than now" and invisible.
        ...(minAge > 0
          ? [
              opts.deferredSkipsWait
                ? or(lt(galaxies.createdAt, new Date(now.getTime() - minAge)), HAS_CREATING_SEASON)
                : lt(galaxies.createdAt, new Date(now.getTime() - minAge)),
            ]
          : []),
        ...(opts.galaxyIds ? [inArray(galaxies.id, opts.galaxyIds)] : [])
      )
    );
  // Self-heal stranded seasons: 'creating' rows whose galaxy already went
  // active (the pre-fix admin resume opened worlds without opening seasons).
  // Scoped like the candidate scan so tests stay hermetic.
  const strandedGalaxies = db
    .select({ id: galaxies.id })
    .from(galaxies)
    .where(and(eq(galaxies.status, "active"), ...(opts.galaxyIds ? [inArray(galaxies.id, opts.galaxyIds)] : [])));
  await db
    .update(seasons)
    .set({ status: "active" })
    .where(and(eq(seasons.status, "creating"), inArray(seasons.galaxyId, strandedGalaxies)));

  const resumed: string[] = [];
  for (const { id } of candidates) {
    // Atomic claim: one worker wins; a live lease (refreshed per pass) blocks the rest.
    const claimed = await db
      .update(galaxies)
      .set({ generationClaimedAt: now })
      .where(
        and(
          eq(galaxies.id, id),
          eq(galaxies.status, "generating"),
          or(isNull(galaxies.generationClaimedAt), lt(galaxies.generationClaimedAt, new Date(now.getTime() - 10 * 60_000)))
        )
      )
      .returning({ id: galaxies.id });
    if (claimed.length === 0) continue;
    try {
      const market = await opts.marketFor(id);
      const result = await resumeGeneration(db, {
        galaxyId: id,
        market,
        createdBy: "worker-generation",
        onPass: async () => {
          await db.update(galaxies).set({ generationClaimedAt: new Date() }).where(eq(galaxies.id, id));
        },
      });
      // (resumeGeneration opened the season with the world.)
      await db.update(galaxies).set({ generationClaimedAt: null }).where(eq(galaxies.id, id));
      resumed.push(id);
      opts.onResumed?.(id, result.ran);
    } catch (err) {
      await db.update(galaxies).set({ generationClaimedAt: null }).where(eq(galaxies.id, id));
      opts.onError?.(id, err);
    }
  }
  return { resumed };
}
