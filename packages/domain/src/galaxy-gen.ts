/**
 * Layered galaxy generation — plan §2.5. Every pass is a PURE function:
 * (seed, params, context) → row data. Same seed + params + version ⇒
 * byte-identical output, which is what makes live galaxies patchable and
 * generation replayable. The runner (apps/game repos/generation.ts) writes
 * rows, validates inside the transaction, and records the galaxy_passes
 * ledger row.
 *
 * Content values are v1-parity defaults; the world-structure spec (owed)
 * refines them as data without touching this machinery.
 */
import { seededRng } from "./combat/participants.js";
import { initialPortStock, type MarketCatalog, type PortStockSeed } from "./market-catalog.js";
import type { NamedNpcBehavior } from "./npc-lifecycle.js";
import type { Region } from "./resources.js";

/** Stable string→uint32 seed (FNV-1a) — pass seeds derive from galaxy seed + pass name. */
export function hashSeed(...parts: Array<string | number>): number {
  let h = 0x811c9dc5;
  for (const part of parts) {
    for (const ch of String(part)) {
      h ^= ch.charCodeAt(0);
      h = Math.imul(h, 0x01000193);
    }
    h ^= 0x7c;
  }
  return h >>> 0;
}

export interface TopologyParams {
  sectorCount: number;
  /** Extra random links beyond the connectivity backbone, as a fraction of sectors. */
  extraLinkFactor: number;
  /** Fraction of extra links that are one-way. */
  oneWayFraction: number;
}

export const DEFAULT_TOPOLOGY_PARAMS: TopologyParams = { sectorCount: 500, extraLinkFactor: 0.6, oneWayFraction: 0.1 };

export interface GeneratedSector {
  number: number;
  gridX: number;
  gridY: number;
  region: Region;
  territory: "federation" | "pirate" | "unincorporated";
  safeZone: boolean;
}

export interface GeneratedLink {
  fromSector: number;
  toSector: number;
}

/** Region by normalized distance ring (B1 gradient: core → rim). */
export function regionForDistance(d: number): Region {
  if (d < 0.08) return "fed_core";
  if (d < 0.2) return "fed_space";
  if (d < 0.4) return "inner";
  if (d < 0.65) return "middle";
  if (d < 0.85) return "outer";
  return "outer_rim";
}

/**
 * topology@v1 — spiral-ish scatter on a grid, distance-ringed regions,
 * territory bands (federation core, pirate pockets on the rim), and a link
 * graph = spanning backbone (guaranteed connectivity) + seeded extras.
 */
export function topologyPass(seed: number, params: TopologyParams): { sectors: GeneratedSector[]; links: GeneratedLink[] } {
  const rng = seededRng(seed);
  const n = params.sectorCount;
  const gridSize = Math.ceil(Math.sqrt(n) * 1.6);
  const half = Math.floor(gridSize / 2);

  // v2 placement (the fiftyk fix): the old rejection-sampling loop confined
  // each sector to a thin annulus that SATURATES for n ≳ 1000 — the
  // do/while never terminated and a 50k create spun one CPU forever.
  // Instead: enumerate every grid cell once, sort by jittered distance,
  // take the first n. O(n log n), zero rejection, numbers stay ≈
  // distance-ordered, and the jitter keeps the scatter organic.
  const cells: Array<{ x: number; y: number; key: number }> = [];
  for (let x = -half; x <= half; x++) {
    for (let y = -half; y <= half; y++) {
      const d = Math.sqrt(x * x + y * y);
      cells.push({ x, y, key: d + rng() * 2.5 });
    }
  }
  cells.sort((a, b) => a.key - b.key);
  const sectors: GeneratedSector[] = [];
  // Sector 0 sits at the exact center (the sort can jitter it off — pin it).
  const centerIdx = cells.findIndex((c) => c.x === 0 && c.y === 0);
  if (centerIdx > 0) {
    const [center] = cells.splice(centerIdx, 1);
    cells.unshift(center!);
  }
  for (let i = 0; i < n; i++) {
    const { x, y } = cells[i]!;
    const distance = Math.sqrt(x * x + y * y) / (half || 1);
    const region = i === 0 ? "fed_core" : regionForDistance(Math.min(1, distance));
    const territory =
      region === "fed_core" || region === "fed_space"
        ? "federation"
        : (region === "outer" || region === "outer_rim") && rng() < 0.35
          ? "pirate"
          : "unincorporated";
    sectors.push({ number: i, gridX: x, gridY: y, region, territory, safeZone: i === 0 });
  }

  // Connectivity backbone: each sector links to a random earlier sector (both ways).
  const links: GeneratedLink[] = [];
  const seen = new Set<string>();
  const addLink = (a: number, b: number, bidirectional: boolean) => {
    if (a === b) return;
    const key = `${a}>${b}`;
    if (!seen.has(key)) {
      seen.add(key);
      links.push({ fromSector: a, toSector: b });
    }
    if (bidirectional) {
      const back = `${b}>${a}`;
      if (!seen.has(back)) {
        seen.add(back);
        links.push({ fromSector: b, toSector: a });
      }
    }
  };
  for (let i = 1; i < n; i++) {
    const parent = Math.floor(rng() * i);
    addLink(i, parent, true);
  }
  const extras = Math.floor(n * params.extraLinkFactor);
  for (let i = 0; i < extras; i++) {
    const a = Math.floor(rng() * n);
    const b = Math.floor(rng() * n);
    addLink(a, b, rng() >= params.oneWayFraction);
  }
  return { sectors, links };
}

// ---------------------------------------------------------------------------
// topology@v3 — flavored link fabric + territory v2 (walkthrough items 7/8).
// Placement keeps v2's saturation-proof jittered-distance cell sort; what
// changes is EVERYTHING around it:
//   • base links = grid adjacency (each sector ↔ its placed orthogonal
//     neighbors, always bidirectional) instead of v2's random-parent backbone
//   • ~1-in-5 sectors also link one diagonal neighbor (flavor links keep the
//     v2 one-way fraction concept)
//   • FEDERATION HIGHWAYS: a few long-range bidirectional links between
//     fed_core/fed_space and distant regions (middle and beyond)
//   • ONE-WAY SMUGGLING ROUTES out of pirate/outer_rim space to distant space
//   • territory v2: pirate territory is a CONTIGUOUS outermost band — the
//     outermost pirateBandFraction of sectors by true distance (v2 scattered
//     35% pockets are gone); federation stays the fed_core+fed_space rule
//   • connectivity is guaranteed by stitching orphan grid components with a
//     minimal link (grid adjacency over jitter-placed cells can strand cells)
// Live galaxies keep v1/v2 — this is a NEW versioned pass.
// ---------------------------------------------------------------------------

export interface TopologyParamsV3 {
  sectorCount: number;
  /** Fraction of sectors that also link one diagonal neighbor (~1 in 5). */
  diagonalFraction: number;
  /** Fraction of diagonal FLAVOR links that are one-way (base grid links are always bidirectional). */
  oneWayFraction: number;
  /** Federation highway count; null = max(2, round(sectorCount / 500)). */
  federationHighways: number | null;
  /** One-way smuggling route count; null = max(2, round(sectorCount / 1000)). */
  smugglingRoutes: number | null;
  /** Outermost fraction of sectors (by true distance) that become the contiguous pirate band. */
  pirateBandFraction: number;
}

export const DEFAULT_TOPOLOGY_PARAMS_V3: TopologyParamsV3 = {
  sectorCount: 500,
  diagonalFraction: 0.2,
  oneWayFraction: 0.1,
  federationHighways: null,
  smugglingRoutes: null,
  pirateBandFraction: 0.08,
};

export function validateTopologyParamsV3(p: TopologyParamsV3): string[] {
  const errors: string[] = [];
  if (p.diagonalFraction < 0 || p.diagonalFraction > 1) errors.push("topology v3: diagonalFraction must be in [0, 1]");
  if (p.oneWayFraction < 0 || p.oneWayFraction > 1) errors.push("topology v3: oneWayFraction must be in [0, 1]");
  if (p.pirateBandFraction <= 0 || p.pirateBandFraction > 0.5) errors.push("topology v3: pirateBandFraction must be in (0, 0.5]");
  if (p.federationHighways !== null && (!Number.isInteger(p.federationHighways) || p.federationHighways < 0)) {
    errors.push("topology v3: federationHighways must be null or a non-negative integer");
  }
  if (p.smugglingRoutes !== null && (!Number.isInteger(p.smugglingRoutes) || p.smugglingRoutes < 0)) {
    errors.push("topology v3: smugglingRoutes must be null or a non-negative integer");
  }
  return errors;
}

export interface TopologyV3Result {
  sectors: GeneratedSector[];
  /** The full link set that gets written (base + diagonals + highways + routes + stitches). */
  links: GeneratedLink[];
  /** Metadata views into `links` — the schema carries no link names yet, so these exist for ledger row counts and tests. */
  federationHighways: GeneratedLink[];
  smugglingRoutes: GeneratedLink[];
  connectivityStitches: GeneratedLink[];
}

/**
 * Directional reachability audit (2026-08-23, the Lucifer bug): the v3
 * connectivity guarantee union-finds the UNDIRECTED graph, but one-way links
 * exist (diagonal oneWayFraction rolls, smuggling routes) — so a sector can
 * pass the undirected check while being a directional trap. At default
 * params ~6% of seeds ship one: a rim sector whose only edge is an inbound
 * one-way. A player who scatters or routes in can never leave.
 *
 * `cannotReachZero` = trap sectors (no directed path back to sector 0 —
 * players get stuck). `unreachableFromZero` = orphan content (no directed
 * path in — players can never get there). Strong connectivity = both empty.
 */
export function findDirectionalTraps(
  sectorNumbers: number[],
  links: Array<{ fromSector: number; toSector: number }>
): { cannotReachZero: number[]; unreachableFromZero: number[] } {
  const out = new Map<number, number[]>(sectorNumbers.map((n) => [n, []]));
  const rev = new Map<number, number[]>(sectorNumbers.map((n) => [n, []]));
  for (const l of links) {
    out.get(l.fromSector)?.push(l.toSector);
    rev.get(l.toSector)?.push(l.fromSector);
  }
  const bfs = (adjacency: Map<number, number[]>): Set<number> => {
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
    return seen;
  };
  const reachableFromZero = bfs(out);
  const canReachZero = bfs(rev); // reversed edges: who has a directed path TO 0
  return {
    cannotReachZero: sectorNumbers.filter((n) => !canReachZero.has(n)).sort((a, b) => a - b),
    unreachableFromZero: sectorNumbers.filter((n) => !reachableFromZero.has(n)).sort((a, b) => a - b),
  };
}

/**
 * Deterministic strong-connectivity repair: while any directional trap
 * exists, stitch the lowest-numbered trapped sector to its nearest healthy
 * sector (grid distance, lowest-number tiebreak) with a BIDIRECTIONAL link,
 * then re-audit — one stitch usually heals a whole pocket. Pure and
 * rng-free, so it is safe both inside a versioned pass and as a fix pass
 * over a live galaxy's rows. Returns only the ADDED links; never duplicates
 * an existing edge. Idempotent: a strongly connected graph adds nothing.
 */
export function stitchDirectionalTraps(
  sectors: Array<{ number: number; gridX: number; gridY: number }>,
  links: Array<{ fromSector: number; toSector: number }>
): GeneratedLink[] {
  const working = [...links];
  const added: GeneratedLink[] = [];
  const have = new Set(working.map((l) => `${l.fromSector}>${l.toSector}`));
  const numbers = sectors.map((s) => s.number);
  const posOf = new Map(sectors.map((s) => [s.number, s]));
  for (let guard = 0; guard < sectors.length; guard++) {
    const { cannotReachZero, unreachableFromZero } = findDirectionalTraps(numbers, working);
    const bad = new Set([...cannotReachZero, ...unreachableFromZero]);
    if (bad.size === 0) break;
    const trapped = Math.min(...bad);
    const tp = posOf.get(trapped)!;
    let best: { to: number; gap: number } | null = null;
    for (const s of sectors) {
      if (bad.has(s.number) || s.number === trapped) continue;
      const gap = Math.hypot(s.gridX - tp.gridX, s.gridY - tp.gridY);
      if (!best || gap < best.gap || (gap === best.gap && s.number < best.to)) best = { to: s.number, gap };
    }
    if (!best) break; // no healthy sector exists (degenerate graph) — nothing to stitch toward
    for (const [from, to] of [
      [trapped, best.to],
      [best.to, trapped],
    ] as const) {
      const key = `${from}>${to}`;
      if (!have.has(key)) {
        have.add(key);
        const link = { fromSector: from, toSector: to };
        working.push(link);
        added.push(link);
      }
    }
  }
  return added;
}

export interface TopologyV4Result extends TopologyV3Result {
  /** Strong-connectivity repairs over the v3 graph (the v4 difference). */
  directionalStitches: GeneratedLink[];
}

/**
 * v4 = v3 + the directional escape guarantee. Same seed ⇒ same v3 graph,
 * then deterministic trap stitching — a separate version so ledgered v3
 * galaxies stay replayable byte-for-byte.
 */
export function topologyPassV4(seed: number, params: TopologyParamsV3): TopologyV4Result {
  const v3 = topologyPassV3(seed, params);
  const directionalStitches = stitchDirectionalTraps(
    v3.sectors.map((s) => ({ number: s.number, gridX: s.gridX, gridY: s.gridY })),
    v3.links
  );
  return { ...v3, links: [...v3.links, ...directionalStitches], directionalStitches };
}

export function topologyPassV3(seed: number, params: TopologyParamsV3): TopologyV3Result {
  const rng = seededRng(seed);
  const n = params.sectorCount;
  const gridSize = Math.ceil(Math.sqrt(n) * 1.6);
  const half = Math.floor(gridSize / 2);

  // Placement: identical approach to v2 (jittered-distance cell sort, sector 0 pinned).
  const cells: Array<{ x: number; y: number; key: number }> = [];
  for (let x = -half; x <= half; x++) {
    for (let y = -half; y <= half; y++) {
      const d = Math.sqrt(x * x + y * y);
      cells.push({ x, y, key: d + rng() * 2.5 });
    }
  }
  cells.sort((a, b) => a.key - b.key);
  const centerIdx = cells.findIndex((c) => c.x === 0 && c.y === 0);
  if (centerIdx > 0) {
    const [center] = cells.splice(centerIdx, 1);
    cells.unshift(center!);
  }

  const placed = cells.slice(0, n).map(({ x, y }, i) => ({ number: i, x, y, dist: Math.sqrt(x * x + y * y) }));

  // Territory v2: the outermost pirateBandFraction by TRUE distance form one
  // contiguous annulus (fed regions are innermost, so excluding them keeps
  // the band shape; sector 0 is never pirate).
  const regionOf = (p: { number: number; dist: number }): Region =>
    p.number === 0 ? "fed_core" : regionForDistance(Math.min(1, p.dist / (half || 1)));
  const pirateCount = Math.max(1, Math.round(n * params.pirateBandFraction));
  const bandCandidates = placed
    .filter((p) => {
      const r = regionOf(p);
      return p.number !== 0 && r !== "fed_core" && r !== "fed_space";
    })
    .sort((a, b) => b.dist - a.dist || a.number - b.number);
  const pirateNumbers = new Set(bandCandidates.slice(0, pirateCount).map((p) => p.number));

  const sectors: GeneratedSector[] = placed.map((p) => {
    const region = regionOf(p);
    const territory =
      region === "fed_core" || region === "fed_space" ? "federation" : pirateNumbers.has(p.number) ? "pirate" : "unincorporated";
    return { number: p.number, gridX: p.x, gridY: p.y, region, territory, safeZone: p.number === 0 };
  });

  const byCell = new Map<string, number>(placed.map((p) => [`${p.x},${p.y}`, p.number]));
  const links: GeneratedLink[] = [];
  const seen = new Set<string>();
  const addLink = (a: number, b: number, bidirectional: boolean): GeneratedLink[] => {
    const added: GeneratedLink[] = [];
    if (a === b) return added;
    for (const [from, to] of bidirectional ? [[a, b], [b, a]] : [[a, b]]) {
      const key = `${from}>${to}`;
      if (!seen.has(key)) {
        seen.add(key);
        const link = { fromSector: from!, toSector: to! };
        links.push(link);
        added.push(link);
      }
    }
    return added;
  };

  // Base fabric: orthogonal grid adjacency, always bidirectional.
  const ORTHO = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
  const DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]] as const;
  for (const p of placed) {
    for (const [dx, dy] of ORTHO) {
      const neighbor = byCell.get(`${p.x + dx},${p.y + dy}`);
      if (neighbor !== undefined) addLink(p.number, neighbor, true);
    }
  }

  // Diagonal flavor links (~1 in diagonalFraction), one-way at oneWayFraction.
  for (const p of placed) {
    if (rng() >= params.diagonalFraction) continue;
    const options = DIAG.map(([dx, dy]) => byCell.get(`${p.x + dx},${p.y + dy}`)).filter((v): v is number => v !== undefined);
    if (options.length === 0) continue;
    const target = options[Math.floor(rng() * options.length)]!;
    addLink(p.number, target, rng() >= params.oneWayFraction);
  }

  const pick = <T>(pool: T[]): T => pool[Math.floor(rng() * pool.length)]!;

  // Federation highways: long-range bidirectional core ↔ distant-region links.
  // (The sector_links schema carries no metadata column, so highway names
  // live only in this result's metadata arrays for now.)
  const federationHighways: GeneratedLink[] = [];
  const highwayCount = params.federationHighways ?? Math.max(2, Math.round(n / 500));
  const fedPool = sectors.filter((s) => s.region === "fed_core" || s.region === "fed_space").map((s) => s.number);
  const distantPool = sectors.filter((s) => REGION_DEPTH[s.region] >= 3).map((s) => s.number);
  for (let i = 0; i < highwayCount && fedPool.length > 0 && distantPool.length > 0; i++) {
    const added = addLink(pick(fedPool), pick(distantPool), true);
    if (added.length > 0) federationHighways.push(added[0]!);
  }

  // One-way smuggling routes: pirate/outer_rim space → a distant sector.
  const smugglingRoutes: GeneratedLink[] = [];
  const routeCount = params.smugglingRoutes ?? Math.max(2, Math.round(n / 1000));
  const rimPool = sectors.filter((s) => s.territory === "pirate" || s.region === "outer_rim").map((s) => s.number);
  const posOf = new Map(placed.map((p) => [p.number, p]));
  const maxDist = placed.reduce((m, p) => Math.max(m, p.dist), 0);
  for (let i = 0; i < routeCount && rimPool.length > 0; i++) {
    const from = pick(rimPool);
    const fromPos = posOf.get(from)!;
    let to = from;
    for (let attempt = 0; attempt < 10; attempt++) {
      const candidate = Math.floor(rng() * n);
      const pos = posOf.get(candidate)!;
      to = candidate;
      const gap = Math.hypot(pos.x - fromPos.x, pos.y - fromPos.y);
      if (candidate !== from && gap >= maxDist / 2) break;
    }
    const added = addLink(from, to, false);
    if (added.length > 0) smugglingRoutes.push(added[0]!);
  }

  // Connectivity guarantee: grid adjacency over jitter-placed cells can strand
  // cells at the rim. Union-find the undirected graph, then stitch every
  // orphan component to its nearest outside sector with a bidirectional link.
  const parent = new Array<number>(n).fill(0).map((_, i) => i);
  const find = (x: number): number => {
    let root = x;
    while (parent[root] !== root) root = parent[root]!;
    while (parent[x] !== root) {
      const next = parent[x]!;
      parent[x] = root;
      x = next;
    }
    return root;
  };
  const union = (a: number, b: number): void => {
    parent[find(a)] = find(b);
  };
  for (const l of links) union(l.fromSector, l.toSector);

  const connectivityStitches: GeneratedLink[] = [];
  const components = new Map<number, number[]>();
  for (const p of placed) {
    const root = find(p.number);
    components.set(root, [...(components.get(root) ?? []), p.number]);
  }
  const orphanRoots = [...components.keys()].filter((r) => r !== find(0)).sort((a, b) => a - b);
  for (const root of orphanRoots) {
    if (find(root) === find(0)) continue; // an earlier stitch merged it
    let best: { from: number; to: number; gap: number } | null = null;
    for (const m of components.get(root)!) {
      const mp = posOf.get(m)!;
      for (const p of placed) {
        if (find(p.number) === find(m)) continue;
        const gap = Math.hypot(p.x - mp.x, p.y - mp.y);
        if (!best || gap < best.gap || (gap === best.gap && (m < best.from || (m === best.from && p.number < best.to)))) {
          best = { from: m, to: p.number, gap };
        }
      }
    }
    if (best) {
      const added = addLink(best.from, best.to, true);
      if (added.length > 0) connectivityStitches.push(added[0]!);
      union(best.from, best.to);
    }
  }

  return { sectors, links, federationHighways, smugglingRoutes, connectivityStitches };
}

export interface WormholeParams {
  /** Guaranteed core↔rim bridges (B5). */
  coreRimBridges: number;
  randomWormholes: number;
  unstableFraction: number;
}

export const DEFAULT_WORMHOLE_PARAMS: WormholeParams = { coreRimBridges: 2, randomWormholes: 3, unstableFraction: 0.3 };

export interface GeneratedWormhole {
  fromSector: number;
  toSector: number;
  bidirectional: boolean;
  stable: boolean;
  name: string;
}

/** wormholes@v1 — the B5 transit network. */
export function wormholePass(seed: number, params: WormholeParams, sectors: GeneratedSector[]): GeneratedWormhole[] {
  const rng = seededRng(seed);
  const core = sectors.filter((s) => s.region === "fed_space" || s.region === "inner").map((s) => s.number);
  const rim = sectors.filter((s) => s.region === "outer" || s.region === "outer_rim").map((s) => s.number);
  const any = sectors.map((s) => s.number);
  const pick = (pool: number[]) => pool[Math.floor(rng() * pool.length)] ?? 0;

  const wormholes: GeneratedWormhole[] = [];
  for (let i = 0; i < params.coreRimBridges && core.length && rim.length; i++) {
    wormholes.push({
      fromSector: pick(core),
      toSector: pick(rim),
      bidirectional: true,
      stable: true, // bridges are reliable infrastructure
      name: `Transit Gate ${i + 1}`,
    });
  }
  for (let i = 0; i < params.randomWormholes; i++) {
    const from = pick(any);
    let to = pick(any);
    if (to === from) to = (to + 1) % sectors.length;
    wormholes.push({
      fromSector: from,
      toSector: to,
      bidirectional: rng() < 0.7,
      stable: rng() >= params.unstableFraction,
      name: `Anomaly ${String.fromCharCode(65 + (i % 26))}`,
    });
  }
  return wormholes;
}

export interface PortsParams {
  /** Ports per sector (v1 ~0.15). */
  density: number;
}
export const DEFAULT_PORTS_PARAMS: PortsParams = { density: 0.15 };

export interface GeneratedPort {
  sectorNumber: number;
  name: string;
  archetype: string;
  stock: PortStockSeed[];
}

const PORT_NAMES = ["Haven", "Reach", "Landing", "Terminal", "Depot", "Crossing", "Anchorage", "Bazaar", "Refuge", "Yard"];

/** Region-appropriate archetype pools (B6: capitals + rim outposts; world spec refines). */
function archetypePoolFor(region: Region, territory: string): string[] {
  if (territory === "pirate") return ["pirate", "blackmarket", "standard"];
  switch (region) {
    case "fed_core":
    case "fed_space":
      return ["federation", "standard", "tech", "research_port"];
    case "inner":
      return ["standard", "agri", "tech", "depot"];
    case "middle":
      return ["standard", "agri", "depot", "mining"];
    case "outer":
      return ["mining", "depot", "standard", "pirate"];
    case "outer_rim":
      return ["mining", "blackmarket", "pirate", "depot"];
  }
}

/**
 * ports@v1 — one stardock capital at sector 0, then density-scattered
 * region-appropriate archetypes with catalog-derived stock (one copy).
 */
export function portsPass(
  seed: number,
  params: PortsParams,
  sectors: GeneratedSector[],
  market: MarketCatalog
): GeneratedPort[] {
  const rng = seededRng(seed);
  const byKey = new Map(market.archetypes.map((a) => [a.key, a]));
  const mk = (sectorNumber: number, archetypeKey: string, idx: number): GeneratedPort => {
    const archetype = byKey.get(archetypeKey) ?? market.archetypes[0]!;
    return {
      sectorNumber,
      name: `${archetype.name.split(" ")[0]} ${PORT_NAMES[idx % PORT_NAMES.length]} ${idx}`,
      archetype: archetype.key,
      stock: initialPortStock(archetype, market.tuning),
    };
  };

  const ports: GeneratedPort[] = [mk(0, "stardock", 0)];
  let idx = 1;
  for (const sector of sectors) {
    if (sector.number === 0) continue;
    if (rng() >= params.density) continue;
    const pool = archetypePoolFor(sector.region, sector.territory).filter((k) => byKey.has(k));
    if (pool.length === 0) continue;
    ports.push(mk(sector.number, pool[Math.floor(rng() * pool.length)]!, idx++));
  }
  return ports;
}

// ---------------------------------------------------------------------------
// ports@v2 — territory-correct pools + the three starports (items 8/9/12/21).
//   • Pirate territory stocks ONLY underworld archetypes (pirate/blackmarket);
//     blackmarket NEVER generates outside pirate territory (v1's outer_rim
//     pool loses it); pirate bases also appear in outer/outer_rim
//     unincorporated space; lawful pools stay per-region as v1.
//   • Exactly three starports per galaxy: the stardock capital at sector 0
//     (unchanged), the PIRATE HAVEN at the sector closest to the center of
//     the pirate band, and THE MERCHANT EXCHANGE in the middle band, placed
//     as far as possible from both other starports. All deterministic.
// Live galaxies keep ports@v1.
// ---------------------------------------------------------------------------

/** Territory-correct archetype pools (item 9). */
export function archetypePoolForV2(region: Region, territory: string): string[] {
  if (territory === "pirate") return ["pirate", "blackmarket"];
  switch (region) {
    case "fed_core":
    case "fed_space":
      return ["federation", "standard", "tech", "research_port"];
    case "inner":
      return ["standard", "agri", "tech", "depot"];
    case "middle":
      return ["standard", "agri", "depot", "mining"];
    case "outer":
      return ["mining", "depot", "standard", "pirate"];
    case "outer_rim":
      return ["mining", "pirate", "depot"];
  }
}

const distOf = (s: GeneratedSector): number => Math.hypot(s.gridX, s.gridY);

/**
 * The sector closest to the CENTER of the pirate band: the band is an annulus
 * by construction (territory v2), so its center is the midpoint of its
 * [min, max] distance range. Ties break to the lower sector number.
 * Falls back to the outermost sector when a galaxy has no pirate band.
 */
export function pirateHavenSector(sectors: GeneratedSector[]): number {
  const band = sectors.filter((s) => s.territory === "pirate");
  const pool = band.length > 0 ? band : sectors.filter((s) => s.number !== 0);
  if (pool.length === 0) return 0;
  const dists = pool.map(distOf);
  const center = band.length > 0 ? (Math.min(...dists) + Math.max(...dists)) / 2 : Math.max(...dists);
  return pool.reduce((best, s) => {
    const gap = Math.abs(distOf(s) - center);
    const bestGap = Math.abs(distOf(best) - center);
    return gap < bestGap || (gap === bestGap && s.number < best.number) ? s : best;
  }).number;
}

/**
 * The Merchant Exchange sector: a middle-band sector maximizing the minimum
 * grid distance to BOTH other starports (sector 0 and the pirate haven).
 * Deterministic — no RNG. Falls back inner → outer → any non-starport sector.
 */
export function merchantExchangeSector(sectors: GeneratedSector[], havenSector: number): number {
  const haven = sectors.find((s) => s.number === havenSector);
  const zero = sectors.find((s) => s.number === 0);
  const eligible = (s: GeneratedSector) => s.number !== 0 && s.number !== havenSector && s.territory !== "pirate";
  const pools: Region[] = ["middle", "inner", "outer"];
  let pool: GeneratedSector[] = [];
  for (const region of pools) {
    pool = sectors.filter((s) => s.region === region && eligible(s));
    if (pool.length > 0) break;
  }
  if (pool.length === 0) pool = sectors.filter(eligible);
  if (pool.length === 0) pool = sectors.filter((s) => s.number !== 0 && s.number !== havenSector);
  if (pool.length === 0) return 0;
  const gapTo = (s: GeneratedSector, t: GeneratedSector | undefined) =>
    t ? Math.hypot(s.gridX - t.gridX, s.gridY - t.gridY) : 0;
  return pool.reduce((best, s) => {
    const score = Math.min(gapTo(s, zero), gapTo(s, haven));
    const bestScore = Math.min(gapTo(best, zero), gapTo(best, haven));
    return score > bestScore || (score === bestScore && s.number < best.number) ? s : best;
  }).number;
}

export function portsPassV2(
  seed: number,
  params: PortsParams,
  sectors: GeneratedSector[],
  market: MarketCatalog
): GeneratedPort[] {
  const rng = seededRng(seed);
  const byKey = new Map(market.archetypes.map((a) => [a.key, a]));
  const mk = (sectorNumber: number, archetypeKey: string, idx: number, fixedName?: string): GeneratedPort => {
    const archetype = byKey.get(archetypeKey) ?? market.archetypes[0]!;
    return {
      sectorNumber,
      name: fixedName ?? `${archetype.name.split(" ")[0]} ${PORT_NAMES[idx % PORT_NAMES.length]} ${idx}`,
      archetype: archetype.key,
      stock: initialPortStock(archetype, market.tuning),
    };
  };

  const haven = pirateHavenSector(sectors);
  const exchange = merchantExchangeSector(sectors, haven);
  const ports: GeneratedPort[] = [mk(0, "stardock", 0)];
  if (byKey.has("pirate_haven")) ports.push(mk(haven, "pirate_haven", 0, "Pirate Haven"));
  if (byKey.has("merchant_exchange")) ports.push(mk(exchange, "merchant_exchange", 0, "The Merchant Exchange"));

  const starportSectors = new Set([0, haven, exchange]);
  let idx = 1;
  for (const sector of sectors) {
    if (starportSectors.has(sector.number)) continue;
    if (rng() >= params.density) continue;
    const pool = archetypePoolForV2(sector.region, sector.territory).filter((k) => byKey.has(k));
    if (pool.length === 0) continue;
    ports.push(mk(sector.number, pool[Math.floor(rng() * pool.length)]!, idx++));
  }
  return ports;
}

export interface PlanetsParams {
  density: number;
}
export const DEFAULT_PLANETS_PARAMS: PlanetsParams = { density: 0.1 };

const PLANET_TYPES = ["terran", "oceanic", "volcanic", "ice", "desert", "gas_dwarf"];
const PLANET_NAMES = ["Nova", "Kepler", "Auria", "Vex", "Thane", "Oro", "Lyss", "Marn", "Ceti", "Dray"];

export function planetsPass(
  seed: number,
  params: PlanetsParams,
  sectors: GeneratedSector[]
): Array<{ sectorNumber: number; name: string; planetType: string }> {
  const rng = seededRng(seed);
  const out: Array<{ sectorNumber: number; name: string; planetType: string }> = [];
  let idx = 0;
  for (const sector of sectors) {
    if (sector.number === 0 || rng() >= params.density) continue;
    out.push({
      sectorNumber: sector.number,
      name: `${PLANET_NAMES[Math.floor(rng() * PLANET_NAMES.length)]} ${["I", "II", "III", "IV", "V"][idx % 5]}${idx}`,
      planetType: PLANET_TYPES[Math.floor(rng() * PLANET_TYPES.length)]!,
    });
    idx++;
  }
  return out;
}

export interface HazardsParams {
  density: number;
}
export const DEFAULT_HAZARDS_PARAMS: HazardsParams = { density: 0.06 };

const HAZARD_TABLE: Array<{ type: string; damage: number; triggerChance: number; drifts: boolean; minRegionDepth: number }> = [
  { type: "asteroid_field", damage: 15, triggerChance: 20, drifts: false, minRegionDepth: 2 },
  { type: "radiation_zone", damage: 25, triggerChance: 100, drifts: false, minRegionDepth: 3 },
  { type: "ion_storm", damage: 0, triggerChance: 100, drifts: true, minRegionDepth: 3 },
  { type: "nebula", damage: 0, triggerChance: 100, drifts: false, minRegionDepth: 2 },
];
const REGION_DEPTH: Record<Region, number> = { fed_core: 0, fed_space: 1, inner: 2, middle: 3, outer: 4, outer_rim: 5 };

export function hazardsPass(
  seed: number,
  params: HazardsParams,
  sectors: GeneratedSector[]
): Array<{ sectorNumber: number; hazardType: string; damage: number; triggerChance: number; drifts: boolean }> {
  const rng = seededRng(seed);
  const out = [];
  for (const sector of sectors) {
    if (sector.number === 0 || rng() >= params.density) continue;
    const depth = REGION_DEPTH[sector.region];
    const eligible = HAZARD_TABLE.filter((h) => depth >= h.minRegionDepth);
    if (eligible.length === 0) continue;
    const h = eligible[Math.floor(rng() * eligible.length)]!;
    out.push({ sectorNumber: sector.number, hazardType: h.type, damage: h.damage, triggerChance: h.triggerChance, drifts: h.drifts });
  }
  return out;
}

export interface NamedNpcParams {
  pirateCaptains: number;
  patrolCommanders: number;
}
export const DEFAULT_NAMED_NPC_PARAMS: NamedNpcParams = { pirateCaptains: 3, patrolCommanders: 2 };

const CAPTAIN_NAMES = ["Redmaw Vex", "Iron Hessa", "Blackline Kord", "Saber Quill", "Grim Tally"];
const COMMANDER_NAMES = ["Cmdr. Aster Vale", "Cmdr. Ren Okafor", "Cmdr. Silva Trask"];

/** npcs@v1 — named persistents (B8): big bounties, killable once, world-patchable. */
export function namedNpcPass(
  seed: number,
  params: NamedNpcParams,
  sectors: GeneratedSector[]
): Array<{ name: string; npcType: string; tier: number; sectorNumber: number; stats: object; bounty: number }> {
  const rng = seededRng(seed);
  const rimPool = sectors.filter((s) => REGION_DEPTH[s.region] >= 4).map((s) => s.number);
  const fedPool = sectors.filter((s) => REGION_DEPTH[s.region] <= 1).map((s) => s.number);
  const pick = (pool: number[]) => pool[Math.floor(rng() * pool.length)] ?? 0;
  const out = [];
  for (let i = 0; i < params.pirateCaptains; i++) {
    const tier = 3 + Math.floor(rng() * 3); // 3-5
    out.push({
      name: CAPTAIN_NAMES[i % CAPTAIN_NAMES.length]!,
      npcType: "PIRATE",
      tier,
      sectorNumber: pick(rimPool),
      stats: { fighters: 120 * tier, shields: 100 * tier, torps: 20 * tier },
      bounty: 10_000 * tier,
    });
  }
  for (let i = 0; i < params.patrolCommanders; i++) {
    const tier = 4 + Math.floor(rng() * 2); // 4-5
    out.push({
      name: COMMANDER_NAMES[i % COMMANDER_NAMES.length]!,
      npcType: "PATROL",
      tier,
      sectorNumber: pick(fedPool),
      stats: { fighters: 150 * tier, shields: 140 * tier, torps: 25 * tier },
      bounty: 0,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// named_npcs@v2 — living-world roster: 5 pirates + 5 federation officers,
// each with a title and concrete knobs (tier, stats profile, bounty, roam
// band, rumor frequency, behavior flags). Live galaxies keep v1; new ones
// get v2. Roster is params — world-patchable like every other pass knob.
// ---------------------------------------------------------------------------

export interface NamedNpcSpec {
  name: string;
  /** Epithet for feed copy — "the Warlord", "Fleet Admiral". */
  title: string;
  npcType: "PIRATE" | "PATROL" | "TRADER";
  tier: number;
  /** Region band(s) the NPC spawns in and roams within. */
  roamRegions: Region[];
  bounty: number;
  /** Multipliers over the tier baseline; escape is absolute (default 0.3). */
  statsProfile?: { fighters?: number; shields?: number; torps?: number; escape?: number };
  behavior?: NamedNpcBehavior;
}

export interface NamedNpcParamsV2 {
  roster: NamedNpcSpec[];
}

export const DEFAULT_NAMED_NPC_ROSTER: NamedNpcSpec[] = [
  // ── Pirates ──────────────────────────────────────────────────────────────
  { name: "Redmaw Vex", title: "the Warlord", npcType: "PIRATE", tier: 5, roamRegions: ["outer_rim"], bounty: 150_000 },
  {
    name: "Iron Hessa", title: "the Corsair Queen", npcType: "PIRATE", tier: 4,
    roamRegions: ["outer", "outer_rim"], bounty: 60_000, statsProfile: { escape: 0.6 },
  },
  {
    name: "Blackline Kord", title: "the Smuggler King", npcType: "PIRATE", tier: 4,
    roamRegions: ["middle", "outer"], bounty: 60_000,
    behavior: { contrabandDrop: { key: "stolen_equipment", units: 10 } },
  },
  {
    name: "Saber Quill", title: "the Phantom", npcType: "PIRATE", tier: 3,
    roamRegions: ["outer"], bounty: 30_000, statsProfile: { escape: 0.5 },
    behavior: { rumorFrequency: 0.25 }, // hard to track
  },
  {
    name: "Grim Tally", title: "the Butcher", npcType: "PIRATE", tier: 4,
    roamRegions: ["outer_rim"], bounty: 75_000, behavior: { alwaysAmbush: true },
  },
  // ── Federation ───────────────────────────────────────────────────────────
  { name: "Adm. Aster Vale", title: "Fleet Admiral", npcType: "PATROL", tier: 5, roamRegions: ["fed_core"], bounty: 0 },
  { name: "Cmdr. Silva Trask", title: "Border Commodore", npcType: "PATROL", tier: 4, roamRegions: ["inner"], bounty: 0 },
  { name: "Cmdr. Ren Okafor", title: "Customs Marshal", npcType: "PATROL", tier: 4, roamRegions: ["fed_space", "inner"], bounty: 0 },
  { name: "Capt. Odessa Rhee", title: "Bounty Warden", npcType: "PATROL", tier: 4, roamRegions: ["inner", "middle"], bounty: 0 },
  { name: "Maj. Callum Dray", title: "the Inquisitor", npcType: "PATROL", tier: 3, roamRegions: ["fed_space"], bounty: 0 },
  // ── Merchant princes (mercenaries & trader-interactions spec §6) ─────────
  // Deep manifests (§4 caps × namedMultiplier), rich robbery loot, robbable
  // or killable exactly once — the row stays dead for the season either way.
  {
    name: "Ondrea Vask", title: "the Cargo Baroness", npcType: "TRADER", tier: 4,
    roamRegions: ["inner", "middle"], bounty: 0, statsProfile: { escape: 0.5 },
    behavior: { contrabandDrop: { key: "black_tech", units: 8 } },
  },
  {
    name: "Halloran Tsu", title: "the Freeport Magnate", npcType: "TRADER", tier: 5,
    roamRegions: ["outer", "outer_rim"], bounty: 0, statsProfile: { escape: 0.4 },
    behavior: { rumorFrequency: 0.5 },
  },
];

export const DEFAULT_NAMED_NPC_PARAMS_V2: NamedNpcParamsV2 = { roster: DEFAULT_NAMED_NPC_ROSTER };

/** Roster sanity for world patches — bad regions/tiers fail the pass tx. */
export function validateNamedNpcRoster(roster: NamedNpcSpec[]): string[] {
  const errors: string[] = [];
  const regions = new Set<string>(Object.keys(REGION_DEPTH));
  if (!Array.isArray(roster) || roster.length === 0) return ["named_npcs roster: must be a non-empty array"];
  for (const spec of roster) {
    if (!spec.name) errors.push("named_npcs roster: entry missing name");
    if (spec.npcType !== "PIRATE" && spec.npcType !== "PATROL" && spec.npcType !== "TRADER") {
      errors.push(`named_npcs roster ${spec.name}: bad npcType`);
    }
    if (!Number.isInteger(spec.tier) || spec.tier < 1 || spec.tier > 5) errors.push(`named_npcs roster ${spec.name}: tier must be 1-5`);
    if (!spec.roamRegions?.length) errors.push(`named_npcs roster ${spec.name}: roamRegions required`);
    for (const r of spec.roamRegions ?? []) if (!regions.has(r)) errors.push(`named_npcs roster ${spec.name}: unknown region ${r}`);
    if (spec.bounty < 0) errors.push(`named_npcs roster ${spec.name}: bounty must be >= 0`);
    const rumor = spec.behavior?.rumorFrequency;
    if (rumor !== undefined && (rumor < 0 || rumor > 1)) errors.push(`named_npcs roster ${spec.name}: rumorFrequency must be in [0,1]`);
  }
  return errors;
}

export interface GeneratedNamedNpc {
  name: string;
  title: string;
  npcType: string;
  tier: number;
  sectorNumber: number;
  stats: object;
  bounty: number;
  behavior: NamedNpcBehavior;
}

/** Tier baselines match v1 (pirates 120/100/20 ×tier, patrols 150/140/25 ×tier). */
function namedNpcStats(spec: NamedNpcSpec): Record<string, number> {
  const base =
    spec.npcType === "PIRATE"
      ? { fighters: 120 * spec.tier, shields: 100 * spec.tier, torps: 20 * spec.tier }
      : spec.npcType === "TRADER"
        ? // Merchant princes (traders spec §6) run rich, not hard: deep holds
          // and heavy shields, but nothing like a warship's teeth.
          { fighters: 60 * spec.tier, shields: 110 * spec.tier, torps: 8 * spec.tier }
        : { fighters: 150 * spec.tier, shields: 140 * spec.tier, torps: 25 * spec.tier };
  const p = spec.statsProfile ?? {};
  return {
    fighters: Math.round(base.fighters * (p.fighters ?? 1)),
    shields: Math.round(base.shields * (p.shields ?? 1)),
    torps: Math.round(base.torps * (p.torps ?? 1)),
    ...(p.escape !== undefined ? { escape: p.escape } : {}),
  };
}

/** named_npcs@v2 — deterministic roster placement inside each spec's roam band. */
export function namedNpcPassV2(seed: number, params: NamedNpcParamsV2, sectors: GeneratedSector[]): GeneratedNamedNpc[] {
  const rng = seededRng(seed);
  const out: GeneratedNamedNpc[] = [];
  for (const spec of params.roster) {
    const band = new Set<string>(spec.roamRegions);
    const pool = sectors.filter((s) => band.has(s.region) && !s.safeZone).map((s) => s.number);
    // Empty band (tiny galaxies): fall back to any non-safe sector so the roster still lands.
    const fallback = sectors.filter((s) => !s.safeZone).map((s) => s.number);
    const from = pool.length > 0 ? pool : fallback;
    out.push({
      name: spec.name,
      title: spec.title,
      npcType: spec.npcType,
      tier: spec.tier,
      sectorNumber: from[Math.floor(rng() * from.length)] ?? 0,
      stats: namedNpcStats(spec),
      bounty: spec.bounty,
      behavior: { roamRegions: spec.roamRegions, ...(spec.behavior ?? {}) },
    });
  }
  return out;
}

export interface LandmarksParams {
  count: number;
}
export const DEFAULT_LANDMARKS_PARAMS: LandmarksParams = { count: 3 };

const LANDMARKS = [
  { landmarkType: "derelict_fleet", name: "The Silent Armada" },
  { landmarkType: "ancient_ruins", name: "Precursor Ruins" },
  { landmarkType: "crystal_garden", name: "The Crystal Garden" },
  { landmarkType: "dead_star", name: "The Cinder" },
  { landmarkType: "monolith", name: "The Wanderer's Monolith" },
];

/** landmarks@v1 — named destinations (B2), depletable loot budgets. */
export function landmarksPass(
  seed: number,
  params: LandmarksParams,
  sectors: GeneratedSector[]
): Array<{ sectorNumber: number; landmarkType: string; name: string; unique: boolean; lootBudget: number }> {
  const rng = seededRng(seed);
  const pool = sectors.filter((s) => REGION_DEPTH[s.region] >= 3).map((s) => s.number);
  const out = [];
  for (let i = 0; i < Math.min(params.count, LANDMARKS.length); i++) {
    out.push({
      sectorNumber: pool[Math.floor(rng() * pool.length)] ?? 0,
      ...LANDMARKS[i]!,
      unique: true,
      lootBudget: 50_000,
    });
  }
  return out;
}
