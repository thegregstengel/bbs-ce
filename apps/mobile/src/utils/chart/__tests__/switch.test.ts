/**
 * E11 leg 4 — THE SWITCH (starnav-spec v1.0 §1 goal 1, §6, §9 Q5): the
 * retired surfaces' jobs, now on the chart. The Explored / Favorites sheets'
 * filter chips are chart search filters; clearing hostile ordnance (the
 * retired Bridge deployables modal) is an own-sector SectorDetail action.
 */
import { describe, expect, it } from 'vitest';
import type { ChartSector } from '@bbs/contracts/schemas';
import { CHART_FILTERS, FILTER_RESULT_LIMIT, findInChart, passesFilter } from '../search';
import { sectorActions, type SectorActionCtx } from '../actions';

function sector(over: Partial<ChartSector> = {}): ChartSector {
  return {
    number: 1,
    detail: 'poi',
    seenAt: null,
    region: 'inner',
    territory: null,
    gridX: 0,
    gridY: 0,
    links: [],
    poi: { ports: 0, tradingPosts: 0, planets: 0, landmarks: 0 },
    live: null,
    hazards: [],
    deployables: [],
    prices: null,
    visited: true,
    visitCount: 1,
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

const chart: ChartSector[] = [
  sector({ number: 7, favorite: true, favoriteTag: 'ore run' }),
  sector({ number: 12, poi: { ports: 1, tradingPosts: 0, planets: 0, landmarks: 0 } }),
  sector({ number: 30, poi: { ports: 0, tradingPosts: 0, planets: 2, landmarks: 0 }, favorite: true }),
  sector({ number: 41, poi: { ports: 0, tradingPosts: 0, planets: 0, landmarks: 1 }, hasNote: true }),
  sector({ number: 55, poi: null, ownedPlanets: 1 }),
  sector({ number: 70, poi: { ports: 0, tradingPosts: 1, planets: 0, landmarks: 0 }, name: 'Haven' }),
];

describe('chart search filters (Explored + Favorites sheets → the chart)', () => {
  it('offers the retired sheets\' chips: ★ only · has port · has planet · has landmark · noted', () => {
    expect(CHART_FILTERS.map((f) => f.id)).toEqual(['starred', 'port', 'planet', 'landmark', 'note']);
  });

  it('a filter with no query IS the result set, by number', () => {
    expect(findInChart(chart, '', 'starred')).toEqual([7, 30]);
    expect(findInChart(chart, '', 'port')).toEqual([12, 70]); // trading posts count as a port to dock at
    expect(findInChart(chart, '', 'planet')).toEqual([30, 55]); // your own planet counts
    expect(findInChart(chart, '', 'landmark')).toEqual([41]);
    expect(findInChart(chart, '', 'note')).toEqual([41]);
  });

  it('query + filter: the query ranks inside the filtered set', () => {
    expect(findInChart(chart, 'ore', 'starred')).toEqual([7]);
    expect(findInChart(chart, 'haven', 'starred')).toEqual([]);
    expect(findInChart(chart, 'haven', 'port')).toEqual([70]);
  });

  it('no filter + no query = nothing highlighted (plain search)', () => {
    expect(findInChart(chart, '', null)).toEqual([]);
    expect(findInChart(chart, '#12', null)).toEqual([12]);
    expect(passesFilter(chart[0]!, null)).toBe(true);
  });

  it('a big ★ list is bounded (a 232-star captain still fits)', () => {
    const many = Array.from({ length: 900 }, (_, i) => sector({ number: i, favorite: true }));
    expect(findInChart(many, '', 'starred')).toHaveLength(FILTER_RESULT_LIMIT);
    expect(FILTER_RESULT_LIMIT).toBeGreaterThanOrEqual(232);
  });
});

describe('clear hostile ordnance — own-sector action (the retired deployables modal)', () => {
  const base: SectorActionCtx = {
    target: 10,
    here: 10,
    adjacent: false,
    visited: true,
    quote: null,
    warpInstalled: true,
    tesseractInstalled: false,
    turns: 100,
    connected: true,
    peekCached: false,
    wormholes: [],
    beaconsAboard: null,
  };
  const find = (over: Partial<SectorActionCtx>) => sectorActions({ ...base, ...over }).find((a) => a.kind === 'ordnance');

  it('costs the server preview\'s turns', () => {
    expect(find({ hostileOrdnance: { units: 4, turnCost: 2, canAttack: true, blockedReason: null } })).toMatchObject({ cost: '2 turns', turns: 2, disabled: null });
  });
  it('names the server\'s blocker, then turns, then offline', () => {
    expect(find({ hostileOrdnance: { units: 4, turnCost: 2, canAttack: false, blockedReason: 'Immune ships cannot attack' } })?.disabled).toBe('Immune ships cannot attack');
    expect(find({ turns: 1, hostileOrdnance: { units: 4, turnCost: 2, canAttack: true, blockedReason: null } })?.disabled).toBe('Not enough turns');
    expect(find({ connected: false, hostileOrdnance: { units: 4, turnCost: 2, canAttack: true, blockedReason: null } })?.disabled).toBe('Offline');
  });
});
