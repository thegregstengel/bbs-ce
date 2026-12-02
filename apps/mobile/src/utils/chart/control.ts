/**
 * Chart Control colouring (STARNAV memo reply 4, approved for 3.0) — PURE.
 *
 * The ONE rule for which state a sector is in lives in `sectorControlState`
 * (@bbs/domain, re-exported by @bbs/contracts). This file only maps that
 * state to a theme token and words:
 *
 *   unexplored = grey · explored = green · mine = blue (live, your own and
 *   your corp's) · enemy = red (AS LAST SEEN, dated) · contested = purple.
 *
 * Contested is one purple fill, not a blue/red split: it has to survive the
 * dots LOD (one Path per colour) and stay legible at panel zoom.
 *
 * Enemy control is a dated sighting, so its fill fades with the same §3.3
 * age bands as every other live fact. Blue is live (own data) and never fades.
 */
import { SECTOR_CONTROL_STATES, sectorControlState, type ChartSector, type SectorControlState } from '@bbs/contracts/schemas';
import { CONTROL } from '../../theme';
import { ageOpacity, formatAge } from './age';

export type ChartColourMode = 'control' | 'region';
export const CHART_COLOUR_MODES: ReadonlyArray<ChartColourMode> = ['control', 'region'];
export const DEFAULT_COLOUR_MODE: ChartColourMode = 'control';
export const COLOUR_MODE_LABELS: Readonly<Record<ChartColourMode, string>> = { control: 'Control', region: 'Region' };

export function isColourMode(v: unknown): v is ChartColourMode {
  return v === 'control' || v === 'region';
}

export { SECTOR_CONTROL_STATES, sectorControlState, type SectorControlState };

/**
 * The state's colour in `control` mode; `null` in `region` mode (= draw
 * today's territory stroke + region sweep tint).
 */
export function controlColour(state: SectorControlState, mode: ChartColourMode): string | null {
  if (mode !== 'control') return null;
  return CONTROL[state];
}

/** Base fill alpha per state (the node is a tinted disc; the stroke carries the full colour). */
const FILL_ALPHA: Readonly<Record<SectorControlState, number>> = {
  unexplored: 0,
  explored: 0.22,
  mine: 0.4,
  enemy: 0.45,
  contested: 0.45,
};

export interface ControlPaint {
  state: SectorControlState;
  colour: string;
  /** Fill opacity (0 = outline only). Enemy fades with the age of the sighting. */
  fillOpacity: number;
  /** Stroke opacity — enemy's stroke fades too, never below 0.5 so red stays readable. */
  strokeOpacity: number;
}

/** How a sector paints in Control mode. `now` is the (minute-bucketed) clock. */
export function controlPaint(sector: ChartSector, now: number): ControlPaint {
  const state = sectorControlState(sector);
  const colour = CONTROL[state];
  const age = state === 'enemy' ? ageOpacity(sector.enemyControl?.at, now) : 1;
  return { state, colour, fillOpacity: FILL_ALPHA[state] * age, strokeOpacity: state === 'enemy' ? Math.max(0.5, age) : 1 };
}

/** Legend rows, keyed by state (render in SECTOR_CONTROL_STATES order). */
export const CONTROL_MEANINGS: Readonly<Record<SectorControlState, string>> = {
  unexplored: 'unexplored — never visited or resolved',
  explored: 'explored — nobody holds it, as far as you know',
  mine: 'yours — your or your corp’s planets / ports, or your deployments (live)',
  enemy: 'enemy — held outside your corp, as you last saw it (fades with age)',
  contested: 'contested — you and an enemy both hold something there',
};

function plural(n: number, one: string): string {
  return `${n} ${n === 1 ? one : `${one}s`}`;
}

function pos(v: number | null | undefined): number {
  return typeof v === 'number' && v > 0 ? v : 0;
}

/** "2 planets · 1 port · 3 deployments" — what you hold here (live). Empty string when nothing. */
export function mineText(s: ChartSector): string {
  const planets = pos(s.ownedPlanets) + pos(s.corpPlanets);
  // corpPortsHeld is a SUBSET of portsHeld (contract) — count portsHeld once.
  const ports = pos(s.portsHeld);
  const deps = pos(s.myDeployables);
  const parts: string[] = [];
  if (planets) parts.push(plural(planets, 'planet'));
  if (ports) parts.push(plural(ports, 'port'));
  if (deps) parts.push(plural(deps, 'deployment'));
  const corp = pos(s.corpPlanets) + pos(s.corpPortsHeld) > 0;
  return parts.length ? `${parts.join(' · ')}${corp ? ' (incl. corp)' : ''}` : '';
}

/** "1 planet · 2 ports, 2 h ago" — enemy holdings as last seen. Empty string when none. */
export function enemyText(s: ChartSector, now: number): string {
  const e = s.enemyControl;
  if (!e) return '';
  const parts: string[] = [];
  if (pos(e.planets)) parts.push(plural(e.planets, 'planet'));
  if (pos(e.ports)) parts.push(plural(e.ports, 'port'));
  return parts.length ? `${parts.join(' · ')}, ${formatAge(e.at, now)}` : '';
}

export interface ControlLine {
  state: SectorControlState;
  text: string;
  /** Enemy / contested — the sheet renders it in the warn tone. */
  warn: boolean;
}

/**
 * The SectorDetail control line; `null` for unexplored / explored (the
 * colour already says it).
 *   mine      → "Yours: 2 planets · 1 port · 3 deployments"
 *   enemy     → "Enemy held 1 planet, 2 h ago"
 *   contested → "Contested — yours: 1 planet · enemy held 1 port, 3 d ago"
 */
export function controlLine(s: ChartSector, now: number): ControlLine | null {
  const state = sectorControlState(s);
  switch (state) {
    case 'mine':
      return { state, text: `Yours: ${mineText(s)}`, warn: false };
    case 'enemy':
      return { state, text: `Enemy held ${enemyText(s, now)}`, warn: true };
    case 'contested':
      return { state, text: `Contested — yours: ${mineText(s)} · enemy held ${enemyText(s, now)}`, warn: true };
    default:
      return null;
  }
}
