/**
 * STARNAV 2002 chart rules (starnav-spec v1.0 §3 / §4, 3.0 E11).
 *
 * The chart is a per-captain CACHE of what the sensors already told them —
 * never a new source of truth. Two pure rules live here, and only here:
 *
 *   1. `mergeChartRow` — a chart row is NEVER downgraded (§3.1). A later
 *      `empty` sweep over a sector once seen `full` keeps `full`; dated facts
 *      (contacts, deployables) refresh only from a full or active result;
 *      static facts fill in once and stay.
 *   2. `layersForLevel` — which §4 layers an EFFECTIVE StarNav level unlocks.
 *      The table is the ONE copy; `@bbs/contracts` re-exports it for the
 *      wire schema and the Shipyard reads it for the per-level layer names.
 *
 * The sweep's own rules (range, detail tiers, ghost gate) stay in nav.ts and
 * are untouched: this file decides what is REMEMBERED, not what is SEEN.
 */

// ---------------------------------------------------------------------------
// §4 layers
// ---------------------------------------------------------------------------

/** §4 layer keys, in unlock order (`chart` / `trail` are level 0). */
export const CHART_LAYERS = [
  "chart", // visited sectors, links between known sectors, ★ / notes, beacons, owned / corp planets, ports held (L0)
  "trail", // route history (L0)
  "sweep", // the live ring around you (L1)
  "hazards", // hazard glyphs + deployables kind/qty from scans (L2)
  "ports", // POI icons + price memory with age (L3)
  "contacts", // ships / NPCs / cloak reveal / ghost ring (L4)
  "traffic", // contact aging from the captain's own chart history (L5)
] as const;
export type ChartLayer = (typeof CHART_LAYERS)[number];

/**
 * §4 layer display names — what the Shipyard's Drives panel shows next to
 * each level ("L2 · Hazards") so the purchase reads as "buy Hazards", and
 * what the chart's layer chips say. The ONE copy (contracts re-exports it).
 */
export const CHART_LAYER_TITLES: Readonly<Record<ChartLayer, string>> = {
  chart: "Chart",
  trail: "Trail",
  sweep: "Sweep ring",
  hazards: "Hazards",
  ports: "Ports & prices",
  contacts: "Contacts",
  traffic: "Traffic",
};

/** §4: the minimum StarNav level that unlocks each layer. */
export const CHART_LAYER_MIN_LEVEL: Readonly<Record<ChartLayer, number>> = {
  chart: 0,
  trail: 0,
  sweep: 1,
  hazards: 2,
  ports: 3,
  contacts: 4,
  traffic: 5,
};

/**
 * Layers unlocked at an EFFECTIVE StarNav level (installed device +
 * sensor_mastery), cumulative, in `CHART_LAYERS` order. Fractions floor,
 * negatives read as 0 — the chart itself is never locked.
 */
export function layersForLevel(level: number): ChartLayer[] {
  const effective = Number.isFinite(level) ? Math.max(0, Math.floor(level)) : 0;
  return CHART_LAYERS.filter((layer) => CHART_LAYER_MIN_LEVEL[layer] <= effective);
}

// ---------------------------------------------------------------------------
// §3 chart rows + never-downgrade merge
// ---------------------------------------------------------------------------

/** §3.2 `detail` — best resolution ever achieved for the sector. */
export const CHART_DETAILS = ["ghost", "empty", "poi", "full", "scan"] as const;
export type ChartDetail = (typeof CHART_DETAILS)[number];

/** Resolution rank: ghost < empty < poi < full ≈ scan (§3.1). */
export const CHART_DETAIL_RANK: Readonly<Record<ChartDetail, number>> = {
  ghost: 0,
  empty: 1,
  poi: 2,
  full: 3,
  scan: 3,
};

/** The rank at which DATED facts (contacts, deployables) are trusted. */
const DATED_FACT_RANK = CHART_DETAIL_RANK.full;

export interface ChartPoi {
  ports: number | null;
  tradingPosts: number | null;
  planets: number | null;
  landmarks: number | null;
}

export interface ChartLive {
  players: number | null;
  npcs: number | null;
  hostileNpcs: number | null;
  /** ISO — when these counts were true. */
  seenAt: string;
}

export interface ChartDeployable {
  kind: string;
  quantity: number;
}

/** {portId: {commodity: {buy, sell, at}}} — written at quote time (leg 5). */
export type ChartPriceMemory = Record<string, Record<string, { buy: number | null; sell: number | null; at: string }>>;

/**
 * What one price-showing procedure told the captain (leg 5). A side that is
 * `undefined` was not shown (a one-sided lot quote, a buy, a sell) and keeps
 * the remembered value; `null` is a real "not sold here".
 */
export type ChartPriceSighting = Record<string, Record<string, { buy?: number | null; sell?: number | null; at: string }>>;

/**
 * Enemy control as last seen (chart control colouring):
 * how many planets in the sector were owned by a captain outside the viewer's
 * corp (and not the viewer), and how many ports were held by a holder outside
 * the viewer and the viewer's corp — computed at SIGHTING time, with the
 * viewer's corp membership AT that time. A dated fact like `live`: never a
 * live feed. Deployable owners are never revealed (2026-07-14 ruling), so
 * enemy deployables are not part of it.
 */
export interface ChartControl {
  enemyPlanets: number;
  enemyPorts: number;
  /** ISO — when this was true. */
  at: string;
}

/** One stored chart row (the `sector_chart` columns, ISO timestamps). */
export interface ChartRow {
  detail: ChartDetail;
  /** ISO best-resolution timestamp. */
  seenAt: string;
  region: string | null;
  territory: string | null;
  gridX: number | null;
  gridY: number | null;
  links: number[];
  poi: ChartPoi | null;
  live: ChartLive | null;
  hazards: string[];
  deployables: ChartDeployable[];
  prices: ChartPriceMemory | null;
  /**
   * ISO — the newest price write (leg 5). Not a resolution: it never moves
   * `seenAt`, but the chart read's `since` diff keys on it so a refreshed
   * price reaches a client that already holds the row.
   */
  pricesAt: string | null;
  /** Enemy control as last seen at poi+ (null = never resolved at poi+ since this landed). */
  control: ChartControl | null;
}

/**
 * What one procedure just told the captain about a sector. `undefined` means
 * "this sighting says nothing about that" (an `empty` sweep tier carries no
 * POI; a sweep carries no hazards) and leaves the stored fact alone; a value
 * — including `[]` — is a real observation.
 */
export interface ChartSighting {
  detail: ChartDetail;
  /** ISO */
  seenAt: string;
  region?: string | null;
  territory?: string | null;
  gridX?: number | null;
  gridY?: number | null;
  links?: number[];
  poi?: ChartPoi | null;
  live?: ChartLive | null;
  hazards?: string[];
  deployables?: ChartDeployable[];
  prices?: ChartPriceSighting | null;
  /** Enemy control seen by this sighting — honoured only at poi+ rank. */
  control?: ChartControl | null;
}

/** The rank at which control (planet/port ownership) is a real observation. */
const CONTROL_RANK = CHART_DETAIL_RANK.poi;

/**
 * Control merge: a dated fact. Only a poi+ sighting carries it; the newer
 * `at` wins (an older one never overwrites); a sighting without it keeps the
 * remembered value.
 */
function mergeControl(existing: ChartControl | null, incoming: ChartSighting): ChartControl | null {
  const c = incoming.control;
  if (c == null || CHART_DETAIL_RANK[incoming.detail] < CONTROL_RANK) return existing;
  if (existing && Date.parse(c.at) < Date.parse(existing.at)) return existing;
  return { enemyPlanets: c.enemyPlanets, enemyPorts: c.enemyPorts, at: c.at };
}

function laterIso(a: string, b: string): string {
  return Date.parse(b) > Date.parse(a) ? b : a;
}

function unionSorted(a: readonly number[], b: readonly number[]): number[] {
  return [...new Set([...a, ...b])].sort((x, y) => x - y);
}

/**
 * Never-downgrade merge (§3.1). Pure: neither argument is mutated.
 *
 *   - `detail` moves only UP the rank ladder; an equal-rank sighting takes the
 *     incoming label (full ↔ scan are peers) and refreshes `seenAt`.
 *   - `seenAt` refreshes when the sighting resolves at ≥ the stored rank, and
 *     never runs backwards.
 *   - Static facts (region, territory, grid) fill once and are then kept.
 *   - `links` accumulate (sorted, deduped); the read path masks them again.
 *   - `poi` and `hazards` refresh whenever the sighting carries them (a poi
 *     tier IS a real look at the sector); POI counts merge per field, so a
 *     source that does not count one kind keeps the remembered count.
 *   - `live` and `deployables` — the dated facts — refresh ONLY from a
 *     full/scan-rank sighting; anything weaker carrying them is ignored.
 *   - `prices` merge per port, per commodity, per side: a side the sighting
 *     does not carry keeps the remembered value; an entry stamped earlier
 *     than the remembered one is ignored. `pricesAt` tracks the newest write.
 *   - `control` (enemy planets/ports as last seen) is a dated fact: only a
 *     poi+ sighting carries it, a newer `at` replaces an older one, and a
 *     ghost/empty sighting (or one without it) never invents or clears it.
 */
export function mergeChartRow(existing: ChartRow | null, incoming: ChartSighting): ChartRow {
  const rankIn = CHART_DETAIL_RANK[incoming.detail];
  if (!existing) {
    const fresh: ChartRow = {
      detail: incoming.detail,
      seenAt: incoming.seenAt,
      region: incoming.region ?? null,
      territory: incoming.territory ?? null,
      gridX: incoming.gridX ?? null,
      gridY: incoming.gridY ?? null,
      links: unionSorted([], incoming.links ?? []),
      poi: incoming.poi ?? null,
      live: rankIn >= DATED_FACT_RANK ? (incoming.live ?? null) : null,
      hazards: [...(incoming.hazards ?? [])],
      deployables: rankIn >= DATED_FACT_RANK ? [...(incoming.deployables ?? [])] : [],
      prices: incoming.prices ? mergePrices(null, incoming.prices) : null,
      pricesAt: latestPriceAt(null, incoming.prices),
      control: mergeControl(null, incoming),
    };
    return fresh;
  }
  const rankEx = CHART_DETAIL_RANK[existing.detail];
  const resolvedAtLeastAsWell = rankIn >= rankEx;
  const merged: ChartRow = {
    detail: resolvedAtLeastAsWell ? incoming.detail : existing.detail,
    seenAt: resolvedAtLeastAsWell ? laterIso(existing.seenAt, incoming.seenAt) : existing.seenAt,
    region: existing.region ?? incoming.region ?? null,
    territory: existing.territory ?? incoming.territory ?? null,
    gridX: existing.gridX ?? incoming.gridX ?? null,
    gridY: existing.gridY ?? incoming.gridY ?? null,
    links: unionSorted(existing.links, incoming.links ?? []),
    poi: mergePoi(existing.poi, incoming.poi),
    live: rankIn >= DATED_FACT_RANK && incoming.live != null ? { ...incoming.live } : existing.live,
    hazards: incoming.hazards !== undefined ? [...incoming.hazards] : existing.hazards,
    deployables:
      rankIn >= DATED_FACT_RANK && incoming.deployables !== undefined
        ? incoming.deployables.map((d) => ({ ...d }))
        : existing.deployables,
    prices: mergePrices(existing.prices, incoming.prices),
    pricesAt: latestPriceAt(existing.pricesAt ?? null, incoming.prices),
    control: mergeControl(existing.control ?? null, incoming),
  };
  return merged;
}

/**
 * POI counts merge per field: a source that does not count one kind (an
 * active scan has no trading-post column) leaves the remembered count alone
 * instead of blanking it.
 */
function mergePoi(existing: ChartPoi | null, incoming: ChartPoi | null | undefined): ChartPoi | null {
  if (incoming == null) return existing;
  return {
    ports: incoming.ports ?? existing?.ports ?? null,
    tradingPosts: incoming.tradingPosts ?? existing?.tradingPosts ?? null,
    planets: incoming.planets ?? existing?.planets ?? null,
    landmarks: incoming.landmarks ?? existing?.landmarks ?? null,
  };
}

function mergePrices(existing: ChartPriceMemory | null, incoming: ChartPriceSighting | null | undefined): ChartPriceMemory | null {
  if (!incoming) return existing;
  const out: ChartPriceMemory = {};
  for (const [portId, commodities] of Object.entries(existing ?? {})) {
    out[portId] = Object.fromEntries(Object.entries(commodities).map(([commodity, quote]) => [commodity, { ...quote }]));
  }
  for (const [portId, commodities] of Object.entries(incoming)) {
    const port = (out[portId] ??= {});
    for (const [commodity, quote] of Object.entries(commodities)) {
      const before = port[commodity];
      // An older observation never overwrites a newer one.
      if (before && Date.parse(quote.at) < Date.parse(before.at)) continue;
      port[commodity] = {
        buy: quote.buy !== undefined ? quote.buy : (before?.buy ?? null),
        sell: quote.sell !== undefined ? quote.sell : (before?.sell ?? null),
        at: quote.at,
      };
    }
  }
  return out;
}

/** The newest `at` across the remembered stamp and an incoming price sighting. */
function latestPriceAt(existing: string | null, incoming: ChartPriceSighting | null | undefined): string | null {
  let latest = existing;
  for (const commodities of Object.values(incoming ?? {})) {
    for (const quote of Object.values(commodities)) {
      if (latest === null || Date.parse(quote.at) > Date.parse(latest)) latest = quote.at;
    }
  }
  return latest;
}

// ---------------------------------------------------------------------------
// Control colouring (STARNAV chart)
// ---------------------------------------------------------------------------

/**
 * The chart's Control colour states — the ONE rule (contracts re-exports it,
 * the client draws it):
 *
 *   - `unexplored` (grey)  — not visited and never resolved at poi or richer.
 *   - `explored`   (green) — known, nobody's (as far as the captain knows).
 *   - `mine`       (blue)  — the captain or their corp controls something
 *                            here: owned / corp planet, held port, own
 *                            deployables (LIVE — it is the captain's own data).
 *   - `enemy`      (red)   — planets / ports held by someone outside the
 *                            captain's corp, AS LAST SEEN (never live).
 *   - `contested`          — both mine and enemy; the client draws it split
 *                            (blue/red) or purple.
 */
export const SECTOR_CONTROL_STATES = ["unexplored", "explored", "mine", "enemy", "contested"] as const;
export type SectorControlState = (typeof SECTOR_CONTROL_STATES)[number];

/**
 * What `sectorControlState` reads — a structural subset of the wire
 * `ChartSector`, so the client passes the sector straight in. Everything on
 * it is already relative to the viewing captain (the chart is per-captain),
 * so no separate viewer argument is needed. Optional fields read as 0/null
 * (an older server that does not send them).
 */
export interface SectorControlInput {
  detail: ChartDetail;
  visited: boolean;
  ownedPlanets?: number | null | undefined;
  corpPlanets?: number | null | undefined;
  portsHeld?: number | null | undefined;
  corpPortsHeld?: number | null | undefined;
  myDeployables?: number | null | undefined;
  enemyControl?: { planets: number; ports: number; at?: string | undefined } | null | undefined;
}

/** Control colour for one chart sector (rules above; table-tested). */
export function sectorControlState(sector: SectorControlInput): SectorControlState {
  const explored = sector.visited || CHART_DETAIL_RANK[sector.detail] >= CONTROL_RANK;
  if (!explored) return "unexplored";
  const n = (v: number | null | undefined) => (typeof v === "number" && v > 0 ? v : 0);
  const mine =
    n(sector.ownedPlanets) + n(sector.corpPlanets) + n(sector.portsHeld) + n(sector.corpPortsHeld) + n(sector.myDeployables) > 0;
  const enemy = n(sector.enemyControl?.planets) + n(sector.enemyControl?.ports) > 0;
  if (mine && enemy) return "contested";
  if (mine) return "mine";
  if (enemy) return "enemy";
  return "explored";
}
