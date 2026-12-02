/**
 * Control colouring (STARNAV memo reply 4) — pure helpers. Node env.
 */
import { describe, expect, it } from 'vitest';
import { chartOutput, type ChartSector } from '@bbs/contracts/schemas';
import { COLORS, CONTROL } from '../../../theme';
import {
  CHART_COLOUR_MODES,
  CONTROL_MEANINGS,
  DEFAULT_COLOUR_MODE,
  SECTOR_CONTROL_STATES,
  controlColour,
  controlLine,
  controlPaint,
  isColourMode,
  sectorControlState,
} from '../control';
import { portHeading, priceLines } from '../prices';
import { fixtureChart } from '../fixture';

const NOW = Date.parse('2026-10-20T12:00:00Z');
const H = 3600_000;
const iso = (ago: number) => new Date(NOW - ago).toISOString();

function sector(over: Partial<ChartSector> = {}): ChartSector {
  return {
    number: 1,
    detail: 'poi',
    seenAt: iso(H),
    region: 'middle',
    territory: 'unincorporated',
    gridX: 0,
    gridY: 0,
    links: [],
    poi: { ports: 1, tradingPosts: 0, planets: 1, landmarks: 0 },
    live: null,
    hazards: [],
    deployables: [],
    prices: null,
    visited: true,
    visitCount: 1,
    lastVisitedAt: iso(H),
    favorite: false,
    favoriteTag: null,
    hasNote: false,
    ownedPlanets: 0,
    corpPlanets: 0,
    portsHeld: 0,
    ...over,
  };
}

describe('controlColour', () => {
  it('maps every SECTOR_CONTROL_STATES value to its CONTROL token in control mode', () => {
    const tokens = new Set(Object.values(COLORS));
    for (const st of SECTOR_CONTROL_STATES) {
      const c = controlColour(st, 'control');
      expect(c).toBe(CONTROL[st]);
      expect(tokens.has(c as never)).toBe(true);
      expect(CONTROL_MEANINGS[st].length).toBeGreaterThan(0);
    }
  });

  it.each([
    ['unexplored', COLORS.TEXT_TERTIARY],
    ['explored', COLORS.GREEN],
    ['mine', COLORS.BLUE],
    ['enemy', COLORS.RED],
    ['contested', COLORS.PURPLE],
  ] as const)('%s → the agreed palette', (st, colour) => {
    expect(controlColour(st, 'control')).toBe(colour);
  });

  it('returns null in region mode (today’s colouring applies)', () => {
    for (const st of SECTOR_CONTROL_STATES) expect(controlColour(st, 'region')).toBeNull();
  });

  it('five distinct colours', () => {
    expect(new Set(SECTOR_CONTROL_STATES.map((s) => controlColour(s, 'control'))).size).toBe(5);
  });

  it('mode defaults to control and validates stored values', () => {
    expect(DEFAULT_COLOUR_MODE).toBe('control');
    expect(CHART_COLOUR_MODES).toEqual(['control', 'region']);
    expect(isColourMode('region')).toBe(true);
    expect(isColourMode('Region')).toBe(false);
    expect(isColourMode(null)).toBe(false);
  });
});

describe('controlPaint', () => {
  it('enemy fill fades with the age of the sighting; mine never fades', () => {
    const fresh = controlPaint(sector({ enemyControl: { planets: 1, ports: 0, at: iso(10 * 60_000) } }), NOW);
    const week = controlPaint(sector({ enemyControl: { planets: 1, ports: 0, at: iso(3 * 24 * H) } }), NOW);
    const old = controlPaint(sector({ enemyControl: { planets: 1, ports: 0, at: iso(30 * 24 * H) } }), NOW);
    expect(fresh.state).toBe('enemy');
    expect(fresh.fillOpacity).toBeGreaterThan(week.fillOpacity);
    expect(week.fillOpacity).toBeGreaterThan(old.fillOpacity);
    expect(old.strokeOpacity).toBeGreaterThanOrEqual(0.5);
    const mine = controlPaint(sector({ myDeployables: 2 }), NOW);
    expect(mine.state).toBe('mine');
    expect(mine.strokeOpacity).toBe(1);
  });

  it('unexplored is an outline only', () => {
    const p = controlPaint(sector({ visited: false, detail: 'empty' }), NOW);
    expect(p.state).toBe('unexplored');
    expect(p.fillOpacity).toBe(0);
  });
});

describe('controlLine', () => {
  it('mine: "Yours: …" counting corp planets, ports once, deployments', () => {
    const l = controlLine(sector({ ownedPlanets: 1, corpPlanets: 1, portsHeld: 1, corpPortsHeld: 1, myDeployables: 3 }), NOW)!;
    expect(l.state).toBe('mine');
    expect(l.text).toBe('Yours: 2 planets · 1 port · 3 deployments (incl. corp)');
    expect(l.warn).toBe(false);
  });

  it('enemy: dated, as last seen', () => {
    const l = controlLine(sector({ enemyControl: { planets: 1, ports: 0, at: iso(2 * H) } }), NOW)!;
    expect(l.text).toBe('Enemy held 1 planet, 2 h ago');
    expect(l.warn).toBe(true);
  });

  it('contested names both sides', () => {
    const l = controlLine(sector({ myDeployables: 1, enemyControl: { planets: 0, ports: 2, at: iso(3 * 24 * H) } }), NOW)!;
    expect(l.state).toBe('contested');
    expect(l.text).toBe('Contested — yours: 1 deployment · enemy held 2 ports, 3 d ago');
  });

  it('explored / unexplored say nothing; an old server (no new fields) is explored', () => {
    expect(controlLine(sector(), NOW)).toBeNull();
    expect(controlLine(sector({ visited: false, detail: 'ghost' }), NOW)).toBeNull();
    expect(sectorControlState(sector())).toBe('explored');
  });
});

describe('portHeading', () => {
  it('uses portNames, falls back to "Port N" only when several ports', () => {
    const lines = priceLines({ p2: { fuel: { buy: 1, sell: 1, at: iso(H) } }, p1: { fuel: { buy: 1, sell: 1, at: iso(H) } } }, NOW);
    expect(portHeading(lines[0]!, { p1: 'Kessler Depot' }, 2)).toBe('Kessler Depot');
    expect(portHeading(lines[1]!, { p1: 'Kessler Depot' }, 2)).toBe('Port 2');
    expect(portHeading(lines[0]!, undefined, 1)).toBeNull();
    expect(portHeading(lines[0]!, { p1: 'Kessler Depot' }, 1)).toBe('Kessler Depot');
  });
});

describe('fixture shows all five control states', () => {
  it('has every state, parses, and carries named price memory', () => {
    const fx = fixtureChart();
    expect(chartOutput.safeParse(fx).success).toBe(true);
    const states = new Set(fx.sectors.map((s) => sectorControlState(s)));
    for (const st of SECTOR_CONTROL_STATES) expect(states.has(st)).toBe(true);
    expect(fx.sectors.some((s) => s.portNames && Object.keys(s.portNames).length > 1)).toBe(true);
  });
});
