/**
 * Glyph table (3.0 E11 leg 2). One copy of what each mark means:
 *
 *   port ◆ · trading post ◇ · planet ● · landmark ▲
 *   player △ · pirate △ (red) · NPC □ (#539: a non-hostile NPC is a SQUARE)
 *   ★ favorite · note dot · ⚠ hazard · ▣ deployables · ? ghost contact
 *
 * `glyphsFor` turns a chart sector + the visible layers into the ordered
 * list the canvas and the legend both draw — so they can never disagree.
 */
import type { ChartLayer, ChartSector } from '@bbs/contracts/schemas';
import { CHART_COLORS } from './colors';

export type GlyphKind = 'port' | 'tradingPost' | 'planet' | 'landmark' | 'player' | 'pirate' | 'npc' | 'hazard' | 'deployable' | 'favorite' | 'note' | 'ghost';

export interface Glyph {
  kind: GlyphKind;
  char: string;
  color: string;
  count: number;
  /** Which layer owns the glyph — the legend groups by it. */
  layer: ChartLayer;
  /** Fades with intel age (live layers only, §3.3). */
  aged: boolean;
}

export const GLYPH_CHARS: Readonly<Record<GlyphKind, string>> = {
  port: '◆',
  tradingPost: '◇',
  planet: '●',
  landmark: '▲',
  player: '△',
  pirate: '△',
  npc: '□',
  hazard: '⚠',
  deployable: '▣',
  favorite: '★',
  note: '•',
  ghost: '?',
};

export const GLYPH_COLORS: Readonly<Record<GlyphKind, string>> = {
  port: CHART_COLORS.poi,
  tradingPost: CHART_COLORS.poi,
  planet: CHART_COLORS.poi,
  landmark: CHART_COLORS.labelDim,
  player: CHART_COLORS.player,
  pirate: CHART_COLORS.pirate,
  npc: CHART_COLORS.npc,
  hazard: CHART_COLORS.hazard,
  deployable: CHART_COLORS.deployable,
  favorite: CHART_COLORS.favorite,
  note: CHART_COLORS.note,
  ghost: CHART_COLORS.ghost,
};

export const GLYPH_LAYER: Readonly<Record<GlyphKind, ChartLayer>> = {
  port: 'ports',
  tradingPost: 'ports',
  planet: 'ports',
  landmark: 'ports',
  player: 'contacts',
  pirate: 'contacts',
  npc: 'contacts',
  hazard: 'hazards',
  deployable: 'hazards',
  favorite: 'chart',
  note: 'chart',
  ghost: 'contacts',
};

/** Human label per glyph — the legend sheet. */
export const GLYPH_LABELS: Readonly<Record<GlyphKind, string>> = {
  port: 'port',
  tradingPost: 'trading post',
  planet: 'planet',
  landmark: 'landmark',
  player: 'player',
  pirate: 'pirate',
  npc: 'NPC',
  hazard: 'hazard',
  deployable: 'deployables',
  favorite: 'favorite',
  note: 'note',
  ghost: 'ghost contact',
};

const AGED: ReadonlySet<GlyphKind> = new Set(['player', 'pirate', 'npc', 'hazard', 'deployable']);

function glyph(kind: GlyphKind, count: number): Glyph {
  return { kind, char: GLYPH_CHARS[kind], color: GLYPH_COLORS[kind], count, layer: GLYPH_LAYER[kind], aged: AGED.has(kind) };
}

/**
 * The glyphs a sector shows under the visible layers, in draw order:
 * POI (ports layer) · contacts (contacts layer) · hazards + deployables
 * (hazards layer). ★ and the note dot are corner marks, not inline glyphs —
 * see `cornerMarks`.
 *
 * Contacts come from the dated `live` block; the canvas overrides them with
 * the live sweep for sectors inside it. A pirate glyph replaces the NPC
 * square only for the hostile count — the rest stay squares (#539).
 */
export function glyphsFor(sector: ChartSector, layers: ReadonlySet<ChartLayer>): Glyph[] {
  const out: Glyph[] = [];
  if (layers.has('ports') && sector.poi) {
    const { ports, tradingPosts, planets, landmarks } = sector.poi;
    if ((ports ?? 0) > 0) out.push(glyph('port', ports ?? 0));
    if ((tradingPosts ?? 0) > 0) out.push(glyph('tradingPost', tradingPosts ?? 0));
    if ((planets ?? 0) > 0) out.push(glyph('planet', planets ?? 0));
    if ((landmarks ?? 0) > 0) out.push(glyph('landmark', landmarks ?? 0));
  }
  if (layers.has('contacts') && sector.live) {
    out.push(...contactGlyphs(sector.live.players, sector.live.npcs, sector.live.hostileNpcs));
  }
  if (layers.has('hazards')) {
    if (sector.hazards.length > 0) out.push(glyph('hazard', sector.hazards.length));
    const dep = sector.deployables.reduce((n, d) => n + d.quantity, 0);
    if (dep > 0) out.push(glyph('deployable', dep));
  }
  return out;
}

/** Player / pirate / NPC glyphs from raw counts (the sweep and the chart share it). */
export function contactGlyphs(players: number | null, npcs: number | null, hostileNpcs: number | null): Glyph[] {
  const out: Glyph[] = [];
  if ((players ?? 0) > 0) out.push(glyph('player', players ?? 0));
  const hostile = hostileNpcs ?? 0;
  const friendly = Math.max(0, (npcs ?? 0) - hostile);
  if (hostile > 0) out.push(glyph('pirate', hostile));
  if (friendly > 0) out.push(glyph('npc', friendly));
  return out;
}

export interface CornerMarks {
  favorite: boolean;
  note: boolean;
  owned: boolean;
  corp: boolean;
  portsHeld: boolean;
}

/** The L0 chart-layer marks that sit on a node's corners / ring. */
export function cornerMarks(sector: ChartSector, layers: ReadonlySet<ChartLayer>): CornerMarks {
  if (!layers.has('chart')) return { favorite: false, note: false, owned: false, corp: false, portsHeld: false };
  return {
    favorite: sector.favorite,
    note: sector.hasNote,
    owned: sector.ownedPlanets > 0,
    corp: sector.corpPlanets > 0,
    portsHeld: sector.portsHeld > 0,
  };
}

/** Legend rows for the layers currently visible, in table order. */
export function legendFor(layers: ReadonlySet<ChartLayer>): Array<{ kind: GlyphKind; char: string; color: string; label: string }> {
  const order: GlyphKind[] = ['port', 'tradingPost', 'planet', 'landmark', 'favorite', 'note', 'hazard', 'deployable', 'player', 'pirate', 'npc', 'ghost'];
  return order
    .filter((k) => layers.has(GLYPH_LAYER[k]))
    .map((k) => ({ kind: k, char: GLYPH_CHARS[k], color: GLYPH_COLORS[k], label: GLYPH_LABELS[k] }));
}
