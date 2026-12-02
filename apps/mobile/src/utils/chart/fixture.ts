/**
 * Synthetic chart (3.0 E11 leg 2) — a deterministic ChartOutput for the
 * design gallery, the renderer tests and the dev-surface fallback while
 * `nav.chart` (leg 1) is still landing. Pure: seed + clock are arguments.
 *
 * Shape: ~600 sectors sampled from a 40×40 grid, me at the centre, detail
 * falling off with distance (scan/full near me, poi further, empty/ghost at
 * the edge), ages spread across the four §3.3 bands, a 12-hop trail, ~16
 * favorites with tags, ~24 notes, hazards + deployables on scanned sectors,
 * a few owned / corp planets and a held port, mine / enemy (three ages) /
 * contested control sectors, named price memory, a level-3 sweep with a
 * ghost ring. `size` scales the grid for the perf notes (5,000 → 120×120).
 */
import { CHART_LAYERS, CHART_LAYER_MIN_LEVEL, type ChartLayer, type ChartOutput, type ChartSector, type ScannerOutput } from '@bbs/contracts/schemas';

export interface FixtureOptions {
  /** Target sector count (default ~600). */
  size?: number;
  /** StarNav level the fixture reports (default 3). */
  level?: number;
  /** Clock the ages hang off (default: epoch 2026-10-20T12:00Z for stable tests). */
  now?: number;
  seed?: number;
}

const DEFAULT_NOW = Date.parse('2026-10-20T12:00:00Z');
const REGIONS = ['fed_core', 'fed_space', 'inner', 'middle', 'outer', 'outer_rim'] as const;
const HAZARDS = ['ion_storm', 'asteroid_field', 'nebula', 'gravity_well'];
const TAGS = ['trade', 'home', 'danger', 'fuel', 'rich'];

/** mulberry32 — small, deterministic. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function iso(now: number, agoMs: number): string {
  return new Date(now - agoMs).toISOString();
}

const HOUR = 3600_000;
const DAY = 24 * HOUR;

/** An age drawn across the four bands (fresh / today / week / old). */
function sampleAge(r: () => number): number {
  const u = r();
  if (u < 0.25) return r() * 50 * 60_000;
  if (u < 0.5) return HOUR + r() * 20 * HOUR;
  if (u < 0.8) return DAY + r() * 5 * DAY;
  return 8 * DAY + r() * 60 * DAY;
}

export function fixtureChart(opts: FixtureOptions = {}): ChartOutput {
  const size = opts.size ?? 600;
  const level = opts.level ?? 3;
  const now = opts.now ?? DEFAULT_NOW;
  const r = rng(opts.seed ?? 2002);

  // Grid side so that ~size cells survive a 37% keep rate.
  const side = Math.max(12, Math.ceil(Math.sqrt(size / 0.37)));
  const centre = Math.floor(side / 2);
  const meNumber = centre * side + centre + 1;

  // Sample cells: keep the centre always, others by a radial falloff + noise.
  const keep = new Set<number>();
  const maxR = Math.hypot(centre, centre);
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const n = y * side + x + 1;
      const d = Math.hypot(x - centre, y - centre);
      const p = d <= 3 ? 1 : 0.6 - 0.35 * (d / maxR);
      if (n === meNumber || r() < p) keep.add(n);
      if (keep.size >= size) break;
    }
    if (keep.size >= size) break;
  }

  const xy = (n: number) => ({ x: (n - 1) % side, y: Math.floor((n - 1) / side) });
  const regionFor = (d: number) => REGIONS[Math.min(REGIONS.length - 1, Math.floor((d / maxR) * REGIONS.length))]!;
  const territoryFor = (region: string, x: number, y: number) => {
    if (region === 'fed_core' || region === 'fed_space') return 'federation';
    if (region === 'outer_rim' || (region === 'outer' && (x + y) % 3 === 0)) return 'pirate';
    return 'unincorporated';
  };

  // Links: 4-neighbours that exist + a sprinkle of diagonals (both rows carry the pair).
  const links = new Map<number, Set<number>>();
  const addLink = (a: number, b: number) => {
    if (!keep.has(a) || !keep.has(b) || a === b) return;
    if (!links.has(a)) links.set(a, new Set());
    if (!links.has(b)) links.set(b, new Set());
    links.get(a)!.add(b);
    links.get(b)!.add(a);
  };
  for (const n of keep) {
    const { x, y } = xy(n);
    if (x + 1 < side) addLink(n, n + 1);
    if (y + 1 < side) addLink(n, n + side);
    if (x + 1 < side && y + 1 < side && r() < 0.18) addLink(n, n + side + 1);
    if (x > 0 && y + 1 < side && r() < 0.12) addLink(n, n + side - 1);
  }

  // Hop distance from me over the link graph (for the sweep + detail falloff).
  const hops = new Map<number, number>([[meNumber, 0]]);
  let frontier = [meNumber];
  while (frontier.length) {
    const next: number[] = [];
    for (const n of frontier) {
      const d = hops.get(n)!;
      for (const to of links.get(n) ?? []) {
        if (!hops.has(to)) {
          hops.set(to, d + 1);
          next.push(to);
        }
      }
    }
    frontier = next;
  }

  const sectors: ChartSector[] = [];
  const favoritesLeft = { n: 16 };
  const notesLeft = { n: 24 };
  const ownedLeft = { n: 2 };
  const corpLeft = { n: 3 };
  const heldLeft = { n: 1 };
  const sorted = [...keep].sort((a, b) => a - b);

  for (const n of sorted) {
    const { x, y } = xy(n);
    const d = Math.hypot(x - centre, y - centre);
    const hop = hops.get(n) ?? 99;
    const region = regionFor(d);
    const territory = territoryFor(region, x, y);
    const u = r();
    let detail: ChartSector['detail'];
    // Falloff by GRID distance (the sampled lattice is below the percolation
    // threshold, so hop counts fragment; the sweep still uses hops).
    if (n === meNumber) detail = 'full';
    else if (d <= 2.5) detail = u < 0.5 ? 'scan' : 'full';
    else if (d <= 6) detail = u < 0.3 ? 'full' : u < 0.8 ? 'poi' : 'empty';
    else if (d <= 11) detail = u < 0.25 ? 'poi' : u < 0.8 ? 'empty' : 'ghost';
    else detail = u < 0.45 ? 'empty' : 'ghost';

    const seenAgo = n === meNumber ? 0 : sampleAge(r);
    const seenAt = detail === 'ghost' && r() < 0.5 ? null : iso(now, seenAgo);
    const visited = n === meNumber || (detail !== 'ghost' && r() < (d <= 6 ? 0.85 : 0.5));
    const visitCount = visited ? 1 + Math.floor(r() * (d <= 3 ? 6 : 2)) : 0;
    const lastVisitedAt = visited ? (n === meNumber ? iso(now, 0) : iso(now, seenAgo + r() * DAY)) : null;

    const hasPoi = detail !== 'ghost' && detail !== 'empty';
    const ports = hasPoi && r() < 0.35 ? 1 : 0;
    const tradingPosts = hasPoi && r() < 0.08 ? 1 : 0;
    const planets = hasPoi && r() < 0.4 ? 1 + (r() < 0.2 ? 1 : 0) : 0;
    const landmarks = hasPoi && r() < 0.1 ? 1 : 0;
    const rich = detail === 'full' || detail === 'scan';
    const npcs = rich && r() < 0.3 ? 1 + Math.floor(r() * 2) : 0;
    const hostile = npcs > 0 && (territory === 'pirate' || r() < 0.3) ? Math.min(npcs, 1 + Math.floor(r() * npcs)) : 0;
    const players = rich && r() < 0.12 ? 1 : 0;

    const favorite = visited && favoritesLeft.n > 0 && r() < 0.12 && favoritesLeft.n-- > 0;
    const hasNote = visited && notesLeft.n > 0 && r() < 0.14 && notesLeft.n-- > 0;
    const ownedPlanets = planets > 0 && visited && ownedLeft.n > 0 && r() < 0.15 && ownedLeft.n-- > 0 ? 1 : 0;
    const corpPlanets = planets > ownedPlanets && visited && corpLeft.n > 0 && r() < 0.15 && corpLeft.n-- > 0 ? 1 : 0;
    const portsHeld = ports > 0 && visited && heldLeft.n > 0 && r() < 0.2 && heldLeft.n-- > 0 ? 1 : 0;

    sectors.push({
      number: n,
      detail,
      seenAt,
      region,
      territory,
      gridX: x,
      gridY: y,
      links: [...(links.get(n) ?? [])].sort((a, b) => a - b),
      poi: hasPoi ? { ports, tradingPosts, planets, landmarks } : null,
      live: rich ? { players, npcs, hostileNpcs: hostile, seenAt: seenAt ?? iso(now, seenAgo) } : null,
      hazards: detail === 'scan' && r() < 0.3 ? [HAZARDS[Math.floor(r() * HAZARDS.length)]!] : visited && r() < 0.03 ? [HAZARDS[0]!] : [],
      deployables: detail === 'scan' && r() < 0.25 ? [{ kind: r() < 0.5 ? 'mine' : 'limpet', quantity: 1 + Math.floor(r() * 5) }] : [],
      prices: null,
      visited,
      visitCount,
      lastVisitedAt,
      favorite,
      favoriteTag: favorite ? TAGS[Math.floor(r() * TAGS.length)]! : null,
      hasNote,
      ownedPlanets,
      corpPlanets,
      portsHeld,
    });
  }

  // A trail: walk 11 hops away from me along links, visits getting older as we go back.
  const byNumber = new Map(sectors.map((s) => [s.number, s]));
  let cur = meNumber;
  const trail: number[] = [];
  for (let i = 0; i < 11; i++) {
    const nbrs = [...(links.get(cur) ?? [])].filter((n) => !trail.includes(n) && n !== meNumber);
    if (nbrs.length === 0) break;
    cur = nbrs[Math.floor(r() * nbrs.length)]!;
    trail.push(cur);
    const s = byNumber.get(cur)!;
    s.visited = true;
    s.visitCount = Math.max(1, s.visitCount);
    s.lastVisitedAt = iso(now, (i + 1) * 7 * 60_000);
    if (s.detail === 'ghost') s.detail = 'empty';
  }

  // Control colouring (memo reply 4): stamp a few mine / enemy / contested
  // sectors near me so the gallery shows all five states, plus remembered
  // prices with port names. Picks walk a fixed order and draw NO rng, so
  // every other fixture value is unchanged.
  const known = sectors
    .filter((s) => s.number !== meNumber && s.visited && s.detail !== 'ghost' && s.detail !== 'empty' && !s.ownedPlanets && !s.corpPlanets && !s.portsHeld)
    .sort((a, b) => Math.hypot(a.gridX! - centre, a.gridY! - centre) - Math.hypot(b.gridX! - centre, b.gridY! - centre) || a.number - b.number);
  const pick = (i: number): ChartSector | undefined => known[i];
  const stamp = (i: number, over: Partial<ChartSector>) => {
    const s = pick(i);
    if (s) Object.assign(s, over);
  };
  // mine: your deployments; a corpmate's port.
  stamp(1, { myDeployables: 3 });
  stamp(4, { portsHeld: 1, corpPortsHeld: 1, poi: { ...(pick(4)?.poi ?? { ports: 0, tradingPosts: 0, planets: 0, landmarks: 0 }), ports: Math.max(1, pick(4)?.poi?.ports ?? 0) } });
  // enemy, at three ages (fresh / this week / old) — the fill fades.
  stamp(2, { enemyControl: { planets: 1, ports: 0, at: iso(now, 20 * 60_000) } });
  stamp(6, { enemyControl: { planets: 0, ports: 2, at: iso(now, 3 * DAY) } });
  stamp(9, { enemyControl: { planets: 2, ports: 1, at: iso(now, 20 * DAY) } });
  // contested: your planet + an enemy port seen 2 h ago.
  stamp(3, { ownedPlanets: 1, enemyControl: { planets: 0, ports: 1, at: iso(now, 2 * HOUR) } });
  stamp(7, { myDeployables: 5, enemyControl: { planets: 1, ports: 0, at: iso(now, 5 * DAY) } });
  // price memory with names: one single-port sector, one two-port sector.
  stamp(5, {
    prices: { 'port-a1': { fuel: { buy: 24, sell: 19, at: iso(now, 40 * 60_000) }, organics: { buy: 41, sell: 33, at: iso(now, 40 * 60_000) } } },
    portNames: { 'port-a1': 'Kessler Depot' },
  });
  stamp(8, {
    prices: {
      'port-b1': { equipment: { buy: 88, sell: 70, at: iso(now, 6 * HOUR) } },
      'port-b2': { fuel: { buy: 22, sell: null, at: iso(now, 4 * DAY) } },
    },
    portNames: { 'port-b1': 'Vanta Exchange', 'port-b2': 'Old Hollow' },
  });

  const me = { sector: meNumber, gridX: centre, gridY: centre };
  const range = level >= 5 ? 3 : Math.min(3, level);
  const layersUnlocked = CHART_LAYERS.filter((l: ChartLayer) => CHART_LAYER_MIN_LEVEL[l] <= level);

  // The live sweep (today's nav.scanner shape) — sectors within range + a ghost ring.
  const sweepSectors = sectors
    .filter((s) => (hops.get(s.number) ?? 99) <= range)
    .map((s) => {
      const dist = hops.get(s.number)!;
      const detail: 'empty' | 'poi' | 'full' = dist === 0 || level >= 5 || (level >= 4 && dist <= 1) ? 'full' : dist <= 1 ? 'poi' : 'empty';
      return {
        number: s.number,
        distance: dist,
        detail,
        region: s.region,
        territory: s.territory,
        gridX: s.gridX ?? 0,
        gridY: s.gridY ?? 0,
        connections: s.links.filter((to) => (hops.get(to) ?? 99) <= range),
        portCount: detail === 'empty' ? null : (s.poi?.ports ?? 0),
        tradingPostCount: detail === 'empty' ? null : (s.poi?.tradingPosts ?? 0),
        planetCount: detail === 'empty' ? null : (s.poi?.planets ?? 0),
        landmarkCount: detail === 'empty' ? null : (s.poi?.landmarks ?? 0),
        playerCount: detail === 'full' ? (s.live?.players ?? 0) : null,
        npcCount: detail === 'full' ? (s.live?.npcs ?? 0) : null,
        hostileNpcCount: detail === 'full' ? (s.live?.hostileNpcs ?? 0) : null,
      };
    });
  const ghostContacts =
    level >= 4
      ? sectors
          .filter((s) => hops.get(s.number) === range + 1)
          .slice(0, 6)
          .map((s) => ({ number: s.number, bearing: bearingOf(centre, centre, s.gridX ?? 0, s.gridY ?? 0) }))
      : [];
  const sweep: ScannerOutput = { level, range, sectors: sweepSectors, ghostContacts };

  return {
    level,
    range,
    me,
    layersUnlocked,
    sectors,
    nextCursor: null,
    asOf: new Date(now).toISOString(),
    sweep,
  };
}

function bearingOf(fx: number, fy: number, tx: number, ty: number): string {
  const a = Math.atan2(ty - fy, tx - fx); // y grows south
  const oct = Math.round(a / (Math.PI / 4));
  const table: Record<number, string> = { 0: 'E', 1: 'SE', 2: 'S', 3: 'SW', 4: 'W', [-4]: 'W', [-3]: 'NW', [-2]: 'N', [-1]: 'NE' };
  return table[oct] ?? 'N';
}

/** The fixture cut into CHART_PAGE_SIZE pages — exercises the store's merge path. */
export function pageFixture(output: ChartOutput, pageSize: number): ChartOutput[] {
  const pages: ChartOutput[] = [];
  for (let i = 0; i < output.sectors.length; i += pageSize) {
    const last = i + pageSize >= output.sectors.length;
    pages.push({
      ...output,
      sectors: output.sectors.slice(i, i + pageSize),
      nextCursor: last ? null : String(i + pageSize),
      sweep: i === 0 ? output.sweep : undefined,
    });
  }
  if (pages.length === 0) pages.push({ ...output, sectors: [], nextCursor: null });
  return pages;
}
