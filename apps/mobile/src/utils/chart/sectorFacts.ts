/**
 * What the one SectorDetail sheet shows about a sector (3.0 E11 leg 3,
 * starnav-spec v1.0 §6) — PURE. The sheet opens from the chart, from a
 * Contacts row and from Sector Peek; each entry knows a different slice, so the facts are folded
 * from whatever is at hand: the chart row (the memory), the live sweep row,
 * a radius-1 peek result, the captain's note. Live sources win for live
 * facts; the chart row supplies the static facts and the dates.
 */
import type { ChartDetail, ChartSector, ScannerOutput } from '@bbs/contracts/schemas';
import { formatAge } from './age';

type SweepRow = ScannerOutput['sectors'][number];

/** A radius-1 `nav.scan` row as the seam returns it (services/actions navScan). */
export interface PeekRow {
  sectorId: string;
  region?: string;
  portCount?: number;
  planetCount?: number;
  landmarkCount?: number;
  playerCount?: number;
  npcCount?: number;
  hazardTypes?: string[];
  /** null/undefined = sensors below the deployables detection level. */
  deployables?: Array<{ kind: string; quantity: number }> | null;
}

export interface SectorNoteFacts {
  favorite: boolean;
  note: string;
  tag?: string | null;
}

export interface SectorFacts {
  number: number;
  name: string | null;
  region: string | null;
  territory: string | null;
  detail: ChartDetail | null;
  isHere: boolean;
  hops: number | null;
  visited: boolean;
  visitCount: number;
  lastVisitedAt: string | null;
  seenAt: string | null;
  poi: { ports: number | null; tradingPosts: number | null; planets: number | null; landmarks: number | null } | null;
  /** Contacts; `live` = from this moment's sweep/peek, else dated memory. */
  contacts: { players: number | null; npcs: number | null; hostileNpcs: number | null; seenAt: string | null; live: boolean } | null;
  hazards: string[];
  /** null = nothing known (or sensors below detection). */
  deployables: Array<{ kind: string; quantity: number }> | null;
  favorite: boolean;
  tag: string | null;
  note: string | null;
  hasNote: boolean;
  ownedPlanets: number;
  corpPlanets: number;
  portsHeld: number;
}

export interface FactsInput {
  number: number;
  here: number;
  chart?: ChartSector | null;
  sweep?: SweepRow | null;
  peek?: PeekRow | null;
  note?: SectorNoteFacts | null;
  hops?: number | null;
  /** Clock for the peek's "seen" stamp. */
  nowIso?: string;
}

export function sectorFacts(input: FactsInput): SectorFacts {
  const { chart, sweep, peek, note } = input;
  const isHere = input.number === input.here;
  const hops = isHere ? 0 : input.hops ?? sweep?.distance ?? null;

  let poi: SectorFacts['poi'] = chart?.poi ?? null;
  if (sweep && sweep.detail !== 'empty') {
    poi = { ports: sweep.portCount, tradingPosts: sweep.tradingPostCount, planets: sweep.planetCount, landmarks: sweep.landmarkCount };
  } else if (peek) {
    poi = { ports: peek.portCount ?? 0, tradingPosts: poi?.tradingPosts ?? null, planets: peek.planetCount ?? 0, landmarks: peek.landmarkCount ?? 0 };
  }

  let contacts: SectorFacts['contacts'] = chart?.live
    ? { players: chart.live.players, npcs: chart.live.npcs, hostileNpcs: chart.live.hostileNpcs, seenAt: chart.live.seenAt, live: false }
    : null;
  if (sweep && sweep.detail === 'full') {
    contacts = { players: sweep.playerCount, npcs: sweep.npcCount, hostileNpcs: sweep.hostileNpcCount, seenAt: null, live: true };
  } else if (peek && (peek.playerCount != null || peek.npcCount != null)) {
    contacts = { players: peek.playerCount ?? null, npcs: peek.npcCount ?? null, hostileNpcs: null, seenAt: input.nowIso ?? null, live: true };
  }

  const hazards = peek?.hazardTypes ?? chart?.hazards ?? [];
  const deployables = peek ? peek.deployables ?? null : chart && (chart.detail === 'scan' || chart.deployables.length > 0) ? chart.deployables : null;

  return {
    number: input.number,
    name: chart?.name ?? null,
    region: chart?.region ?? sweep?.region ?? peek?.region ?? null,
    territory: chart?.territory ?? sweep?.territory ?? null,
    detail: chart?.detail ?? (sweep ? sweep.detail : peek ? 'scan' : null),
    isHere,
    hops,
    visited: chart?.visited ?? isHere,
    visitCount: chart?.visitCount ?? 0,
    lastVisitedAt: chart?.lastVisitedAt ?? null,
    seenAt: chart?.seenAt ?? null,
    poi,
    contacts,
    hazards,
    deployables,
    favorite: note?.favorite ?? chart?.favorite ?? false,
    tag: (note ? note.tag ?? null : chart?.favoriteTag) ?? null,
    note: note?.note ? note.note : null,
    hasNote: note ? !!note.note : chart?.hasNote ?? false,
    ownedPlanets: chart?.ownedPlanets ?? 0,
    corpPlanets: chart?.corpPlanets ?? 0,
    portsHeld: chart?.portsHeld ?? 0,
  };
}

/** "you are here" · "visited · 12 visits · last 3 h ago" · "seen 3 h ago" · "never charted". */
export function ageLine(f: SectorFacts, now: number): string {
  if (f.isHere) return f.visitCount > 0 ? `you are here · ${f.visitCount.toLocaleString()} visit${f.visitCount === 1 ? '' : 's'}` : 'you are here';
  if (f.visited) {
    const parts = ['visited'];
    if (f.visitCount > 0) parts.push(`${f.visitCount.toLocaleString()} visit${f.visitCount === 1 ? '' : 's'}`);
    if (f.lastVisitedAt) parts.push(`last ${formatAge(f.lastVisitedAt, now)}`);
    return parts.join(' · ');
  }
  if (f.seenAt) return `seen ${formatAge(f.seenAt, now)}`;
  if (f.contacts?.live) return 'on your sensors now';
  return 'never charted';
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "2 ports · 1 planet" — null when nothing is known, "nothing there" when resolved empty. */
export function poiLine(f: SectorFacts): string | null {
  if (!f.poi) return f.detail === 'empty' ? 'nothing there' : null;
  const parts: string[] = [];
  if (f.poi.ports) parts.push(plural(f.poi.ports, 'port', 'ports'));
  if (f.poi.tradingPosts) parts.push(plural(f.poi.tradingPosts, 'trading post', 'trading posts'));
  if (f.poi.planets) parts.push(plural(f.poi.planets, 'planet', 'planets'));
  if (f.poi.landmarks) parts.push(plural(f.poi.landmarks, 'landmark', 'landmarks'));
  return parts.length ? parts.join(' · ') : 'nothing there';
}

/** "3 ships · 2 NPCs (1 hostile)" — null when no contact intel. */
export function contactsLine(f: SectorFacts): string | null {
  const c = f.contacts;
  if (!c) return null;
  const parts: string[] = [];
  if (c.players) parts.push(plural(c.players, 'ship', 'ships'));
  if (c.npcs) parts.push(`${plural(c.npcs, 'NPC', 'NPCs')}${c.hostileNpcs ? ` (${c.hostileNpcs} hostile)` : ''}`);
  return parts.length ? parts.join(' · ') : 'no contacts';
}

/** "fed core · Federation" — the region / territory chip text. */
export function regionChip(f: SectorFacts): string | null {
  const region = f.region ? f.region.replace(/_/g, ' ') : null;
  const territory = f.territory && f.territory !== 'unincorporated' ? f.territory.charAt(0).toUpperCase() + f.territory.slice(1) : null;
  if (region && territory) return `${region} · ${territory}`;
  return region ?? territory;
}
