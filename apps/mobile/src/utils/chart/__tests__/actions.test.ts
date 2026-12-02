/**
 * The §6 action matrix (3.0 E11 leg 3, starnav-spec v1.0 §6 / §11) — a table
 * test over `sectorActions`, plus the pure helpers the SectorDetail sheet and
 * the route overlay read (route masking #501, scan rings, facts + age line,
 * name search / labels).
 */
import { describe, expect, it } from 'vitest';
import { scanTurnCost, TURN_COSTS } from '@bbs/domain';
import type { ChartSector } from '@bbs/contracts/schemas';
import { sectorActions, type SectorActionCtx, type SectorActionKind, type WarpQuote } from '../actions';
import { routeSegments, routeText, scanRingRadii } from '../route';
import { ageLine, contactsLine, poiLine, regionChip, sectorFacts } from '../sectorFacts';
import { matchesSearch, searchChart } from '../search';
import { labelText } from '../labels';

const NOW = Date.parse('2026-10-20T12:00:00Z');
const H = 3600_000;

const quote = (over: Partial<WarpQuote> = {}): WarpQuote => ({
  reachable: true,
  visited: true,
  distance: 4,
  cost: 5,
  tesseractCost: 25,
  canAfford: true,
  tesseractCanAfford: true,
  routeMasked: [11, null, null, 14],
  ...over,
});

const ctx = (over: Partial<SectorActionCtx> = {}): SectorActionCtx => ({
  target: 14,
  here: 10,
  adjacent: false,
  visited: false,
  quote: null,
  warpInstalled: true,
  tesseractInstalled: false,
  turns: 100,
  connected: true,
  peekCached: false,
  wormholes: [],
  beaconsAboard: null,
  ...over,
});

const kinds = (c: SectorActionCtx): SectorActionKind[] => sectorActions(c).map((a) => a.kind);
const find = (c: SectorActionCtx, k: SectorActionKind) => sectorActions(c).find((a) => a.kind === k);

describe('sectorActions — the §6 matrix', () => {
  // [case, ctx, expected kinds in render order]
  const table: Array<[string, Partial<SectorActionCtx>, SectorActionKind[]]> = [
    ['adjacent, unvisited, quote pending', { adjacent: true, quote: 'loading' }, ['move', 'peek', 'plan', 'note']],
    ['adjacent, visited + reachable', { adjacent: true, visited: true, quote: quote({ distance: 1, routeMasked: [14] }) }, ['move', 'peek', 'warp', 'plan', 'note']],
    ['adjacent, quote failed', { adjacent: true, quote: null }, ['move', 'peek', 'note']],
    ['far, visited + reachable', { quote: quote() }, ['warp', 'plan', 'note']],
    ['far, visited + reachable + tesseract', { quote: quote(), tesseractInstalled: true }, ['warp', 'tesseract', 'plan', 'note']],
    ['far, tesseract only', { quote: quote(), warpInstalled: false, tesseractInstalled: true }, ['tesseract', 'plan', 'note']],
    ['far, unvisited + reachable', { quote: quote({ visited: false }) }, ['plan', 'note']],
    ['far, unvisited + corp buoy allowed (#584)', { quote: quote({ visited: false, allowed: true }) }, ['warp', 'plan', 'note']],
    ['far, unreachable', { quote: quote({ reachable: false, visited: true }) }, ['note']],
    ['far, unvisited + buy slot (leg 6)', { quote: quote({ visited: false }), buyVisit: { price: 2000, available: true } }, ['plan', 'buyVisit', 'note']],
    ['far, visited + buy slot → no buy', { quote: quote(), buyVisit: { price: 2000, available: true } }, ['warp', 'plan', 'note']],
    ['own sector', { target: 10 }, ['scan', 'beacon', 'note']],
    ['own sector + wormholes', { target: 10, wormholes: [{ id: 'w1', name: 'Rift' }, { id: 'w2', name: 'Maw' }] }, ['scan', 'beacon', 'wormhole', 'wormhole', 'note']],
    ['own sector ignores adjacency/quote', { target: 10, adjacent: true, quote: quote() }, ['scan', 'beacon', 'note']],
    ['own sector + hostile ordnance (leg 4)', { target: 10, hostileOrdnance: { units: 4, turnCost: 2, canAttack: true, blockedReason: null } }, ['scan', 'beacon', 'ordnance', 'note']],
    ['own sector, ordnance preview with 0 units', { target: 10, hostileOrdnance: { units: 0, turnCost: 2, canAttack: false, blockedReason: null } }, ['scan', 'beacon', 'note']],
    ['far sector never offers ordnance', { quote: quote(), hostileOrdnance: { units: 4, turnCost: 2, canAttack: true, blockedReason: null } }, ['warp', 'plan', 'note']],
  ];
  it.each(table)('%s', (_name, over, expected) => {
    expect(kinds(ctx(over))).toEqual(expected);
  });

  it('★ / tag / note is always offered, free', () => {
    for (const [, over] of table) {
      const note = find(ctx(over), 'note')!;
      expect(note.cost).toBe('free');
      expect(note.turns).toBe(0);
    }
  });

  it('move costs TURN_COSTS.move; peek costs the radius-1 scan, free once cached', () => {
    expect(find(ctx({ adjacent: true }), 'move')).toMatchObject({ turns: TURN_COSTS.move, cost: '1 turn', disabled: null });
    expect(find(ctx({ adjacent: true }), 'peek')).toMatchObject({ turns: scanTurnCost(1), disabled: null });
    expect(find(ctx({ adjacent: true, peekCached: true }), 'peek')).toMatchObject({ turns: 0, cost: 'free', disabled: null });
  });

  it('warp shows warpPreview.cost, tesseract its own quote', () => {
    const c = ctx({ quote: quote({ cost: 7, tesseractCost: 30 }), tesseractInstalled: true });
    expect(find(c, 'warp')).toMatchObject({ turns: 7, cost: '7 turns', disabled: null });
    expect(find(c, 'tesseract')).toMatchObject({ turns: 30, cost: '30 turns', disabled: null });
  });

  it('plan route shows hop count + turn cost', () => {
    expect(find(ctx({ quote: quote({ distance: 4, cost: 5 }) }), 'plan')).toMatchObject({ cost: '4 hops · 5 turns', disabled: null });
    expect(find(ctx({ quote: quote({ distance: 1, cost: 1 }) }), 'plan')!.cost).toBe('1 hop · 1 turn');
    expect(find(ctx({ quote: quote({ visited: false, cost: null }) }), 'plan')!.cost).toBe('4 hops');
  });

  it('scan offers rings 1–3 at the per-ring cost', () => {
    const scan = find(ctx({ target: 10 }), 'scan')!;
    expect(scan.radii!.map((r) => [r.radius, r.turns])).toEqual([1, 2, 3].map((r) => [r, scanTurnCost(r)]));
    const poor = find(ctx({ target: 10, turns: scanTurnCost(2) }), 'scan')!;
    expect(poor.radii!.map((r) => r.disabled)).toEqual([null, null, 'Not enough turns']);
    expect(poor.disabled).toBeNull();
  });

  it('wormhole transit costs TURN_COSTS.wormhole and carries the id', () => {
    const w = find(ctx({ target: 10, wormholes: [{ id: 'w1', name: 'Rift' }] }), 'wormhole')!;
    expect(w).toMatchObject({ wormholeId: 'w1', turns: TURN_COSTS.wormhole, label: 'Transit Rift' });
  });

  it('disabled reasons: turns, drive, beacons, offline, plotting', () => {
    expect(find(ctx({ adjacent: true, turns: 0 }), 'move')!.disabled).toBe('Not enough turns');
    expect(find(ctx({ quote: quote({ canAfford: false }) }), 'warp')!.disabled).toBe('Not enough turns');
    expect(find(ctx({ quote: quote(), warpInstalled: false }), 'warp')!.disabled).toBe('No warp drive installed');
    expect(find(ctx({ target: 10, beaconsAboard: 0 }), 'beacon')!.disabled).toMatch(/No beacons/);
    expect(find(ctx({ target: 10, beaconsAboard: null }), 'beacon')!.disabled).toBeNull();
    expect(find(ctx({ quote: 'loading', visited: true }), 'warp')!.disabled).toBe('Plotting…');
    // Offline: every write is off; Plan route only draws the quote already in hand.
    for (const a of sectorActions(ctx({ adjacent: true, connected: false, quote: quote() }))) {
      expect(a.disabled).toBe(a.kind === 'plan' ? null : 'Offline');
    }
  });

  it('buy-the-visit slot carries the intel price and needs a dock that sells intel', () => {
    const b = find(ctx({ quote: quote({ visited: false }), buyVisit: { price: 2000, available: false } }), 'buyVisit')!;
    expect(b).toMatchObject({ credits: 2000, cost: '2,000 cr', disabled: 'Dock where intel is sold' });
  });

  it("a loaded quote's visited flag beats the chart's", () => {
    expect(kinds(ctx({ visited: true, quote: quote({ visited: false }) }))).not.toContain('warp');
    expect(kinds(ctx({ visited: false, quote: quote({ visited: true }) }))).toContain('warp');
  });
});

describe('route overlay — #501 masking', () => {
  it('a run of masked hops collapses into ONE dashed segment between known hops', () => {
    expect(routeSegments({ from: 10, hops: [11, null, null, 14] })).toEqual([
      { a: 10, b: 11, masked: false, hidden: 0 },
      { a: 11, b: 14, masked: true, hidden: 2 },
    ]);
  });
  it('legacy -1 hops are masked too; a masked first hop dashes from me', () => {
    expect(routeSegments({ from: 10, hops: [-1, 12] })).toEqual([{ a: 10, b: 12, masked: true, hidden: 1 }]);
  });
  it('never invents a position for a masked tail', () => {
    expect(routeSegments({ from: 10, hops: [11, null] })).toEqual([{ a: 10, b: 11, masked: false, hidden: 0 }]);
  });
  it('prints masked hops as "?"', () => {
    expect(routeText({ from: 10, hops: [11, null, -1, 14] })).toBe('10 → 11 → ? → ? → 14');
  });
  it('scan rings are 1..radius, capped at 3', () => {
    expect(scanRingRadii(null)).toEqual([]);
    expect(scanRingRadii(2)).toEqual([1, 2]);
    expect(scanRingRadii(9)).toEqual([1, 2, 3]);
  });
});

function sector(over: Partial<ChartSector> = {}): ChartSector {
  return {
    number: 14,
    detail: 'full',
    seenAt: new Date(NOW - 3 * H).toISOString(),
    region: 'outer_rim',
    territory: 'pirate',
    gridX: 3,
    gridY: 4,
    links: [],
    poi: { ports: 2, tradingPosts: 0, planets: 1, landmarks: 0 },
    live: { players: 1, npcs: 2, hostileNpcs: 1, seenAt: new Date(NOW - 3 * H).toISOString() },
    hazards: ['minefield'],
    deployables: [],
    prices: null,
    visited: false,
    visitCount: 0,
    lastVisitedAt: null,
    favorite: false,
    favoriteTag: null,
    hasNote: false,
    ownedPlanets: 0,
    corpPlanets: 0,
    portsHeld: 0,
    name: null,
    ...over,
  };
}

describe('sector facts', () => {
  it('reads the chart row with age', () => {
    const f = sectorFacts({ number: 14, here: 10, chart: sector() });
    expect(ageLine(f, NOW)).toBe('seen 3 h ago');
    expect(poiLine(f)).toBe('2 ports · 1 planet');
    expect(contactsLine(f)).toBe('1 ship · 2 NPCs (1 hostile)');
    expect(f.contacts?.live).toBe(false);
    expect(regionChip(f)).toBe('outer rim · Pirate');
  });
  it('visited line counts visits', () => {
    const f = sectorFacts({ number: 14, here: 10, chart: sector({ visited: true, visitCount: 12, lastVisitedAt: new Date(NOW - 2 * H).toISOString() }) });
    expect(ageLine(f, NOW)).toBe('visited · 12 visits · last 2 h ago');
  });
  it('a live peek beats the chart memory for contacts, hazards and deployables', () => {
    const f = sectorFacts({
      number: 14,
      here: 10,
      chart: sector(),
      peek: { sectorId: '14', portCount: 2, planetCount: 1, landmarkCount: 0, playerCount: 0, npcCount: 0, hazardTypes: [], deployables: [{ kind: 'mines', quantity: 5 }] },
    });
    expect(f.contacts?.live).toBe(true);
    expect(contactsLine(f)).toBe('no contacts');
    expect(f.hazards).toEqual([]);
    expect(f.deployables).toEqual([{ kind: 'mines', quantity: 5 }]);
  });
  it('own sector reads "you are here"; the note wins over the chart flags', () => {
    const f = sectorFacts({ number: 10, here: 10, chart: sector({ number: 10, favorite: false }), note: { favorite: true, note: 'ore', tag: 'run' } });
    expect(f.isHere).toBe(true);
    expect(f.hops).toBe(0);
    expect(ageLine(f, NOW)).toBe('you are here');
    expect([f.favorite, f.tag, f.note, f.hasNote]).toEqual([true, 'run', 'ore', true]);
  });
  it('a peek row alone yields facts without the chart (the legacy ScannerCard source is gone, leg 4)', () => {
    const f = sectorFacts({ number: 14, here: 10, hops: 1, peek: { sectorId: '14', portCount: 1, planetCount: 0, landmarkCount: 0, deployables: [{ kind: 'mines', quantity: 3 }] } });
    expect(f.hops).toBe(1);
    expect(f.detail).toBe('scan');
    expect(poiLine(f)).toBe('1 port');
    expect(f.deployables).toEqual([{ kind: 'mines', quantity: 3 }]);
    expect(ageLine(f, NOW)).toBe('never charted');
  });
});

describe('names (leg 1 `chartSector.name`)', () => {
  it('search matches the row name without an index', () => {
    const s = [sector({ number: 104, name: 'Smugglers Haven' }), sector({ number: 1042 })];
    expect(matchesSearch(s[0]!, 'haven')).toBe(true);
    expect(searchChart(s, 'haven')).toEqual([104]);
  });
  it('labels add the name at the detail LOD only, clipped', () => {
    expect(labelText({ number: 104, name: 'Haven' }, true)).toBe('104 · Haven');
    expect(labelText({ number: 104, name: 'Haven' }, false)).toBe('104');
    expect(labelText({ number: 104, name: 'A very long sector name' }, true)).toBe('104 · A very long s…');
    expect(labelText({ number: 104, name: null }, true)).toBe('104');
  });
});
