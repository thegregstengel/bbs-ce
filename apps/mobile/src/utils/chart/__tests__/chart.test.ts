/**
 * Chart helpers (3.0 E11 leg 2, starnav-spec v1.0 §11 "new pure helpers get
 * invariant tests"). Node env, no RN imports.
 */
import { describe, expect, it } from 'vitest';
import { CHART_LAYERS, CHART_LAYER_MIN_LEVEL, CHART_PAGE_SIZE, chartOutput, type ChartSector } from '@bbs/contracts/schemas';
import { ageBand, ageOpacity, formatAge } from '../age';
import {
  DEFAULT_ENABLED_LAYERS,
  layersFor,
  lockHint,
  nextLockedLayer,
  parseStoredLayers,
  sameLayerSet,
  serializeLayers,
  visibleLayers,
} from '../layers';
import { regionColor, territoryColor } from '../colors';
import { contactGlyphs, cornerMarks, glyphsFor, legendFor } from '../glyphs';
import { BASE_CELL, cameraToFit, commitGesture, cull, hitTest, lodFor, nodeRadius, panCamera, project, unproject, visibleBounds, zoomCameraAt, MAX_ZOOM, MIN_ZOOM } from '../projection';
import { labelDensity, pickLabels, LABEL_CAP } from '../labels';
import { matchesSearch, searchChart } from '../search';
import { DETAIL_RANK, mergeSector, mergeSectors } from '../merge';
import { hopsFrom, linkPairs, sweepSummary, trailFor } from '../trail';
import { fixtureChart, pageFixture } from '../fixture';
import { ACCENT, COLORS } from '../../../theme';

const NOW = Date.parse('2026-10-20T12:00:00Z');
const H = 3600_000;

function sector(over: Partial<ChartSector> = {}): ChartSector {
  return {
    number: 1,
    detail: 'empty',
    seenAt: null,
    region: 'middle',
    territory: 'unincorporated',
    gridX: 0,
    gridY: 0,
    links: [],
    poi: null,
    live: null,
    hazards: [],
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
    ...over,
  };
}

describe('age bands (§3.3)', () => {
  it('maps the four bands by the hour / day / week edges', () => {
    expect(ageBand(new Date(NOW - 10 * 60_000).toISOString(), NOW)).toBe('fresh');
    expect(ageBand(new Date(NOW - 5 * H).toISOString(), NOW)).toBe('today');
    expect(ageBand(new Date(NOW - 3 * 24 * H).toISOString(), NOW)).toBe('week');
    expect(ageBand(new Date(NOW - 30 * 24 * H).toISOString(), NOW)).toBe('old');
    expect(ageBand(null, NOW)).toBe('unknown');
    expect(ageBand('garbage', NOW)).toBe('unknown');
  });
  it('opacity is monotonic: fresh ≥ today ≥ week ≥ old', () => {
    const f = ageOpacity(new Date(NOW).toISOString(), NOW);
    const t = ageOpacity(new Date(NOW - 5 * H).toISOString(), NOW);
    const w = ageOpacity(new Date(NOW - 3 * 24 * H).toISOString(), NOW);
    const o = ageOpacity(new Date(NOW - 30 * 24 * H).toISOString(), NOW);
    expect(f).toBeGreaterThanOrEqual(t);
    expect(t).toBeGreaterThanOrEqual(w);
    expect(w).toBeGreaterThanOrEqual(o);
    expect(f).toBe(1);
  });
  it('formats a readable age', () => {
    expect(formatAge(new Date(NOW - 30_000).toISOString(), NOW)).toBe('just now');
    expect(formatAge(new Date(NOW - 12 * 60_000).toISOString(), NOW)).toBe('12 min ago');
    expect(formatAge(new Date(NOW - 3 * H).toISOString(), NOW)).toBe('3 h ago');
    expect(formatAge(new Date(NOW - 2 * 24 * H).toISOString(), NOW)).toBe('2 d ago');
    expect(formatAge(null, NOW)).toBe('never');
  });
});

describe('layers (§4)', () => {
  it('layersFor mirrors CHART_LAYER_MIN_LEVEL and is cumulative', () => {
    expect(layersFor(0)).toEqual(['chart', 'trail']);
    expect(layersFor(1)).toEqual(['chart', 'trail', 'sweep']);
    expect(layersFor(2)).toContain('hazards');
    expect(layersFor(3)).toContain('ports');
    expect(layersFor(4)).toContain('contacts');
    expect(layersFor(5)).toEqual([...CHART_LAYERS]);
    for (let lv = 0; lv < 5; lv++) {
      const a = layersFor(lv);
      const b = layersFor(lv + 1);
      expect(b.slice(0, a.length)).toEqual(a);
    }
  });
  it('lock hints + the next layer', () => {
    expect(lockHint('hazards')).toBe(`L${CHART_LAYER_MIN_LEVEL.hazards}`);
    expect(nextLockedLayer(0)).toBe('sweep');
    expect(nextLockedLayer(5)).toBeNull();
  });
  it('visible = unlocked ∩ enabled — a toggle never draws a locked layer', () => {
    const v = visibleLayers(['chart', 'trail'], new Set(['chart', 'contacts']));
    expect([...v]).toEqual(['chart']);
  });

  it('layer toggle persistence: round-trip, empty intentional, junk rejected (#609)', () => {
    expect([...DEFAULT_ENABLED_LAYERS]).toEqual([...CHART_LAYERS]);
    const portsOnly = new Set(['ports'] as const);
    const raw = serializeLayers(portsOnly);
    expect(raw).toBe('["ports"]');
    expect(sameLayerSet(parseStoredLayers(raw)!, portsOnly)).toBe(true);

    const empty = parseStoredLayers('[]');
    expect(empty).not.toBeNull();
    expect(empty!.size).toBe(0);

    expect(parseStoredLayers(null)).toBeNull();
    expect(parseStoredLayers('')).toBeNull();
    expect(parseStoredLayers('{nope}')).toBeNull();
    expect(parseStoredLayers('["not-a-layer"]')).toBeNull();
    expect(parseStoredLayers('["ports","ghost","traffic"]')).toEqual(new Set(['ports', 'traffic']));
    // Catalog order on serialize even if the Set was built out of order.
    expect(serializeLayers(new Set(['traffic', 'chart', 'ports']))).toBe('["chart","ports","traffic"]');
  });
});

describe('colours are theme tokens', () => {
  it('territory + region map onto tokens', () => {
    expect(territoryColor('federation')).toBe(ACCENT.federation);
    expect(territoryColor('pirate')).toBe(ACCENT.danger);
    expect(territoryColor('unincorporated')).toBe(COLORS.TEXT_SECONDARY);
    expect(territoryColor(null)).toBe(COLORS.TEXT_SECONDARY);
    const tokens = new Set(Object.values(COLORS) as string[]);
    for (const r of ['fed_core', 'fed_space', 'inner', 'middle', 'outer', 'outer_rim', 'nope', null]) {
      expect(tokens.has(regionColor(r))).toBe(true);
    }
  });
});

describe('glyph table', () => {
  const ALL = new Set(CHART_LAYERS);
  it('#539: a non-hostile NPC is a SQUARE, a pirate a red triangle, a player a triangle', () => {
    const g = contactGlyphs(1, 3, 1);
    expect(g.map((x) => [x.kind, x.char, x.count])).toEqual([
      ['player', '△', 1],
      ['pirate', '△', 1],
      ['npc', '□', 2],
    ]);
    expect(g.find((x) => x.kind === 'pirate')!.color).toBe(COLORS.RED);
    expect(g.find((x) => x.kind === 'npc')!.char).toBe('□');
  });
  it('POI glyphs: port ◆ · planet ● · landmark ▲, gated by the ports layer', () => {
    const s = sector({ detail: 'poi', poi: { ports: 1, tradingPosts: 0, planets: 2, landmarks: 1 } });
    expect(glyphsFor(s, ALL).map((g) => g.char)).toEqual(['◆', '●', '▲']);
    expect(glyphsFor(s, new Set(['chart', 'trail']))).toEqual([]);
  });
  it('hazards + deployables ride the hazards layer and are aged', () => {
    const s = sector({ detail: 'scan', hazards: ['ion_storm'], deployables: [{ kind: 'mine', quantity: 3 }] });
    const g = glyphsFor(s, ALL);
    expect(g.map((x) => [x.kind, x.count, x.aged])).toEqual([
      ['hazard', 1, true],
      ['deployable', 3, true],
    ]);
    expect(glyphsFor(s, new Set(['chart']))).toEqual([]);
  });
  it('corner marks follow the chart layer', () => {
    const s = sector({ favorite: true, hasNote: true, ownedPlanets: 1, portsHeld: 1 });
    expect(cornerMarks(s, ALL)).toEqual({ favorite: true, note: true, owned: true, corp: false, portsHeld: true });
    expect(cornerMarks(s, new Set())).toEqual({ favorite: false, note: false, owned: false, corp: false, portsHeld: false });
  });
  it('legend lists only the visible layers', () => {
    expect(legendFor(new Set(['chart'])).map((l) => l.kind)).toEqual(['favorite', 'note']);
    expect(legendFor(ALL).map((l) => l.kind)).toContain('ghost');
  });
});

describe('projection', () => {
  const vp = { width: 400, height: 300 };
  it('project/unproject round-trip and the camera centre lands mid-viewport', () => {
    const cam = { cx: 10, cy: 20, zoom: 1 };
    expect(project(10, 20, cam, vp)).toEqual({ x: 200, y: 150 });
    expect(project(11, 20, cam, vp).x).toBe(200 + BASE_CELL);
    const p = project(3.5, -2, cam, vp);
    const g = unproject(p.x, p.y, cam, vp);
    expect(g.x).toBeCloseTo(3.5);
    expect(g.y).toBeCloseTo(-2);
  });
  it('pan moves the camera against the drag; zoom keeps the focal point fixed', () => {
    const cam = { cx: 0, cy: 0, zoom: 1 };
    expect(panCamera(cam, BASE_CELL, 0).cx).toBe(-1);
    const focal = { x: 50, y: 60 };
    const before = unproject(focal.x, focal.y, cam, vp);
    const z = zoomCameraAt(cam, 2, vp, focal);
    const after = unproject(focal.x, focal.y, z, vp);
    expect(after.x).toBeCloseTo(before.x);
    expect(after.y).toBeCloseTo(before.y);
    expect(z.zoom).toBe(2);
  });
  it('zoom clamps', () => {
    expect(zoomCameraAt({ cx: 0, cy: 0, zoom: 1 }, 1000, vp).zoom).toBe(MAX_ZOOM);
    expect(zoomCameraAt({ cx: 0, cy: 0, zoom: 1 }, 0.00001, vp).zoom).toBe(MIN_ZOOM);
  });
  it('commitGesture folds translate + centre-scale so the picture does not jump', () => {
    const cam = { cx: 5, cy: 5, zoom: 1 };
    // A gesture that scaled 2× about the centre then dragged 44px right.
    const committed = commitGesture(cam, { x: BASE_CELL, y: 0 }, 2, vp);
    // The grid point that was at the centre is now 44px right of the centre.
    const p = project(5, 5, committed, vp);
    expect(p.x).toBeCloseTo(vp.width / 2 + BASE_CELL);
    expect(p.y).toBeCloseTo(vp.height / 2);
  });
  it('cull keeps what is in the padded bounds and drops ungridded rows', () => {
    const cam = { cx: 0, cy: 0, zoom: 1 };
    const b = visibleBounds(cam, vp, 0);
    const items = [sector({ number: 1, gridX: 0, gridY: 0 }), sector({ number: 2, gridX: 100, gridY: 0 }), sector({ number: 3, gridX: null, gridY: null })];
    expect(cull(items, b).map((s) => s.number)).toEqual([1]);
  });
  it('cameraToFit frames the bounds', () => {
    const cam = cameraToFit({ minX: 0, maxX: 39, minY: 0, maxY: 39 }, vp);
    expect(cam.cx).toBe(19.5);
    const tl = project(0, 0, cam, vp);
    const br = project(39, 39, cam, vp);
    expect(tl.x).toBeGreaterThan(0);
    expect(br.x).toBeLessThan(vp.width);
    expect(br.y).toBeLessThan(vp.height);
  });
  it('lod + node radius step with zoom', () => {
    expect(lodFor(0.1)).toBe('dots');
    expect(lodFor(0.4)).toBe('nodes');
    expect(lodFor(1)).toBe('detail');
    expect(nodeRadius(0.08)).toBeGreaterThanOrEqual(1.5);
    expect(nodeRadius(3)).toBeLessThanOrEqual(13);
  });
  it('hitTest picks the nearest sector within the radius', () => {
    const cam = { cx: 0, cy: 0, zoom: 1 };
    const items = [sector({ number: 1, gridX: 0, gridY: 0 }), sector({ number: 2, gridX: 1, gridY: 0 })];
    expect(hitTest(items, { x: 200 + BASE_CELL - 4, y: 150 }, cam, vp)!.number).toBe(2);
    expect(hitTest(items, { x: 10, y: 10 }, cam, vp)).toBeNull();
  });
});

describe('labels', () => {
  it('density by zoom and a hard cap, priority first', () => {
    expect(labelDensity(0.1)).toBe('none');
    expect(labelDensity(0.4)).toBe('sparse');
    expect(labelDensity(1.2)).toBe('all');
    const many = Array.from({ length: 500 }, (_, i) => sector({ number: i + 1, gridX: i, gridY: 0, favorite: i === 250 }));
    const picked = pickLabels(many, 1.2, 7, new Set([9]));
    expect(picked.size).toBe(LABEL_CAP);
    expect(picked.has(7)).toBe(true);
    expect(picked.has(9)).toBe(true);
    expect(picked.has(251)).toBe(true);
    const sparse = pickLabels(many, 0.4, 7, new Set([9]));
    expect([...sparse].sort((a, b) => a - b)).toEqual([7, 9, 251]);
  });
});

describe('search', () => {
  const s = [sector({ number: 1042, favoriteTag: 'trade' }), sector({ number: 104 }), sector({ number: 7, hasNote: true })];
  const index = { names: new Map([[104, 'Haven Reach']]), notes: new Map([[7, 'good fuel prices here']]) };
  it('matches number prefix, exact #, tag, name and note', () => {
    expect(matchesSearch(s[0]!, '10')).toBe(true);
    expect(matchesSearch(s[1]!, '#104')).toBe(true);
    expect(matchesSearch(s[0]!, '#104')).toBe(false);
    expect(matchesSearch(s[0]!, 'TRADE')).toBe(true);
    expect(matchesSearch(s[1]!, 'haven', index)).toBe(true);
    expect(matchesSearch(s[2]!, 'fuel', index)).toBe(true);
    expect(matchesSearch(s[2]!, 'fuel')).toBe(false);
    expect(matchesSearch(s[2]!, '   ')).toBe(false);
  });
  it('ranks an exact number first, then prefixes', () => {
    expect(searchChart(s, '104', index)).toEqual([104, 1042]);
    expect(searchChart(s, 'haven', index)).toEqual([104]);
    expect(searchChart(s, 'zzz', index)).toEqual([]);
  });
});

describe('merge — never downgrade (§3.1)', () => {
  it('rank order ghost < empty < poi < full < scan', () => {
    expect(DETAIL_RANK.ghost).toBeLessThan(DETAIL_RANK.empty);
    expect(DETAIL_RANK.empty).toBeLessThan(DETAIL_RANK.poi);
    expect(DETAIL_RANK.poi).toBeLessThan(DETAIL_RANK.full);
    expect(DETAIL_RANK.full).toBeLessThan(DETAIL_RANK.scan);
  });
  it('a later empty sweep never downgrades a full row, but visit facts refresh', () => {
    const full = sector({ detail: 'full', seenAt: new Date(NOW - 3 * H).toISOString(), live: { players: 1, npcs: 0, hostileNpcs: 0, seenAt: 'x' }, visitCount: 1 });
    const empty = sector({ detail: 'empty', seenAt: new Date(NOW).toISOString(), visited: true, visitCount: 2, favorite: true, favoriteTag: 'home' });
    const m = mergeSector(full, empty);
    expect(m.detail).toBe('full');
    expect(m.live?.players).toBe(1);
    expect(m.visitCount).toBe(2);
    expect(m.favorite).toBe(true);
    expect(m.favoriteTag).toBe('home');
  });
  it('same rank: the newer seenAt wins; links union', () => {
    const a = sector({ detail: 'full', seenAt: new Date(NOW - H).toISOString(), live: { players: 0, npcs: 2, hostileNpcs: 2, seenAt: 'a' }, links: [2] });
    const b = sector({ detail: 'full', seenAt: new Date(NOW).toISOString(), live: { players: 3, npcs: 0, hostileNpcs: 0, seenAt: 'b' }, links: [3] });
    expect(mergeSector(a, b).live?.players).toBe(3);
    expect(mergeSector(b, a).live?.players).toBe(3);
    expect(mergeSector(a, b).links).toEqual([2, 3]);
  });
  it('a higher rank wins even when older', () => {
    const scan = sector({ detail: 'scan', seenAt: new Date(NOW - 48 * H).toISOString(), hazards: ['ion_storm'] });
    const poi = sector({ detail: 'poi', seenAt: new Date(NOW).toISOString() });
    expect(mergeSector(poi, scan).hazards).toEqual(['ion_storm']);
    expect(mergeSector(scan, poi).detail).toBe('scan');
  });
  it('#589: a server-side clear re-sent at the same rank + seenAt replaces the stale value', () => {
    const seenAt = new Date(NOW - H).toISOString();
    const stale = sector({ number: 7, detail: 'poi', seenAt, enemyControl: { planets: 2, ports: 1, at: seenAt } });
    const cleared = sector({ number: 7, detail: 'poi', seenAt, enemyControl: null });
    expect(mergeSector(stale, cleared).enemyControl).toBeNull();
    const map = new Map<number, ChartSector>([[7, stale]]);
    expect(mergeSectors(map, [cleared])).toEqual([7]);
    expect(map.get(7)!.enemyControl).toBeNull();
  });
  it('mergeSectors reports the changed numbers and keeps grid facts', () => {
    const map = new Map<number, ChartSector>();
    expect(mergeSectors(map, [sector({ number: 1, gridX: 4, gridY: 5 })])).toEqual([1]);
    const changed = mergeSectors(map, [sector({ number: 1, detail: 'poi', gridX: null, gridY: null })]);
    expect(changed).toEqual([1]);
    expect(map.get(1)!.gridX).toBe(4);
    expect(map.get(1)!.detail).toBe('poi');
  });
});

describe('trail + graph', () => {
  it('trail is oldest → newest ending at me, capped at n', () => {
    const s = [
      sector({ number: 1, visited: true, lastVisitedAt: new Date(NOW - 3 * H).toISOString() }),
      sector({ number: 2, visited: true, lastVisitedAt: new Date(NOW - 2 * H).toISOString() }),
      sector({ number: 3, visited: true, lastVisitedAt: new Date(NOW - 1 * H).toISOString() }),
      sector({ number: 4, visited: false }),
      sector({ number: 9, visited: true, lastVisitedAt: new Date(NOW).toISOString() }),
    ];
    expect(trailFor(s, 9)).toEqual([1, 2, 3, 9]);
    expect(trailFor(s, 9, 3)).toEqual([2, 3, 9]);
  });
  it('linkPairs dedupes and drops unknown ends; hopsFrom walks the graph', () => {
    const map = new Map<number, ChartSector>([
      [1, sector({ number: 1, links: [2, 99] })],
      [2, sector({ number: 2, links: [1, 3] })],
      [3, sector({ number: 3, links: [] })],
    ]);
    expect(linkPairs(map)).toEqual([
      [1, 2],
      [2, 3],
    ]);
    const hops = hopsFrom(map, 1);
    expect(hops.get(2)).toBe(1);
    expect(hops.get(3)).toBe(2);
    expect(hops.get(99)).toBe(1); // a known edge to a row we lack still counts
  });
  it('sweep summary reads "N sectors · M hostile"', () => {
    const fx = fixtureChart({ level: 4 });
    const text = sweepSummary(fx.sweep, 4, fx.sectors.length);
    expect(text).toMatch(/^\d+ sectors?/);
    expect(sweepSummary(undefined, 0, 1234)).toBe('1,234 charted');
  });
});

describe('fixture', () => {
  it('is deterministic, ~600 sectors, validates against the contract', () => {
    const a = fixtureChart();
    const b = fixtureChart();
    expect(a).toEqual(b);
    expect(a.sectors.length).toBeGreaterThan(500);
    expect(a.sectors.length).toBeLessThanOrEqual(600);
    expect(chartOutput.safeParse(a).success).toBe(true);
    expect(a.layersUnlocked).toEqual(layersFor(3));
  });
  it('me is in the chart, links are symmetric and inside the set, grid coords are unique', () => {
    const fx = fixtureChart();
    const by = new Map(fx.sectors.map((s) => [s.number, s]));
    expect(by.has(fx.me.sector)).toBe(true);
    const seen = new Set<string>();
    for (const s of fx.sectors) {
      expect(seen.has(`${s.gridX},${s.gridY}`)).toBe(false);
      seen.add(`${s.gridX},${s.gridY}`);
      for (const to of s.links) {
        expect(by.has(to)).toBe(true);
        expect(by.get(to)!.links).toContain(s.number);
      }
    }
  });
  it('covers the mixes the renderer needs: every detail, every age band, trail, favorites, notes, hazards, deployables, ownership', () => {
    const fx = fixtureChart();
    const details = new Set(fx.sectors.map((s) => s.detail));
    for (const d of ['ghost', 'empty', 'poi', 'full', 'scan']) expect(details.has(d as ChartSector['detail'])).toBe(true);
    const bands = new Set(fx.sectors.map((s) => ageBand(s.seenAt, NOW)));
    for (const b of ['fresh', 'today', 'week', 'old']) expect(bands.has(b as never)).toBe(true);
    expect(fx.sectors.filter((s) => s.favorite).length).toBeGreaterThan(5);
    expect(fx.sectors.filter((s) => s.hasNote).length).toBeGreaterThan(5);
    expect(fx.sectors.some((s) => s.hazards.length > 0)).toBe(true);
    expect(fx.sectors.some((s) => s.deployables.length > 0)).toBe(true);
    expect(fx.sectors.some((s) => s.ownedPlanets > 0)).toBe(true);
    expect(fx.sectors.some((s) => s.corpPlanets > 0)).toBe(true);
    expect(fx.sectors.some((s) => s.portsHeld > 0)).toBe(true);
    expect(trailFor(fx.sectors, fx.me.sector).length).toBe(12);
    expect(fx.sweep!.sectors.some((s) => s.distance === 0)).toBe(true);
    expect(fx.sweep!.sectors.every((s) => s.distance <= fx.range)).toBe(true);
  });
  it('scales to 5,000 for the perf notes and pages at CHART_PAGE_SIZE', () => {
    const big = fixtureChart({ size: 5000 });
    expect(big.sectors.length).toBeGreaterThan(4000);
    const pages = pageFixture(big, CHART_PAGE_SIZE);
    expect(pages.length).toBe(Math.ceil(big.sectors.length / CHART_PAGE_SIZE));
    expect(pages[0]!.sweep).toBeDefined();
    expect(pages[1]!.sweep).toBeUndefined();
    expect(pages[pages.length - 1]!.nextCursor).toBeNull();
    const merged = new Map<number, ChartSector>();
    for (const p of pages) mergeSectors(merged, p.sectors);
    expect(merged.size).toBe(big.sectors.length);
  });
  it('level 0 unlocks chart + trail only; level 4 grows a ghost ring', () => {
    expect(fixtureChart({ level: 0 }).layersUnlocked).toEqual(['chart', 'trail']);
    expect(fixtureChart({ level: 4 }).sweep!.ghostContacts.length).toBeGreaterThan(0);
    expect(fixtureChart({ level: 3 }).sweep!.ghostContacts.length).toBe(0);
  });
});
