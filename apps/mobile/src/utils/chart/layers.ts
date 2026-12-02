/**
 * Chart layers (3.0 E11 leg 2, starnav-spec v1.0 §4). Pure: the ONE table
 * is `CHART_LAYER_MIN_LEVEL` in @bbs/contracts/schemas; this file only reads
 * it. The SERVER names the unlocked set (`layersUnlocked`); `layersFor` is the
 * client-side mirror for the fixture, the chips' lock hints and tests.
 */
import { CHART_LAYERS, CHART_LAYER_MIN_LEVEL, CHART_LAYER_TITLES, type ChartLayer } from '@bbs/contracts/schemas';

export type { ChartLayer };
export { CHART_LAYERS };

/** Chip label per layer — the §4 names a captain buys ("buy Hazards", not "buy L2"). */
export const LAYER_LABELS: Readonly<Record<ChartLayer, string>> = {
  chart: 'Chart',
  trail: 'Trail',
  sweep: 'Sweep',
  hazards: 'Hazards',
  ports: 'Ports',
  contacts: 'Contacts',
  traffic: 'Traffic',
};

/** The layers a StarNav level unlocks, in catalog order (cumulative). */
export function layersFor(level: number): ChartLayer[] {
  return CHART_LAYERS.filter((l) => CHART_LAYER_MIN_LEVEL[l] <= level);
}

export function layerUnlockLevel(layer: ChartLayer): number {
  return CHART_LAYER_MIN_LEVEL[layer];
}

export function isLayerUnlocked(layer: ChartLayer, unlocked: ReadonlyArray<ChartLayer>): boolean {
  return unlocked.includes(layer);
}

/** "L2" — what a locked chip shows beside its lock. */
export function lockHint(layer: ChartLayer): string {
  return `L${CHART_LAYER_MIN_LEVEL[layer]}`;
}

/** The layers a level ADDS (exactly at that level), in catalog order. */
export function layersAddedAt(level: number): ChartLayer[] {
  return CHART_LAYERS.filter((l) => CHART_LAYER_MIN_LEVEL[l] === level);
}

/**
 * The Shipyard's per-level line (§4: "buy Hazards", not "buy L2"):
 * "L2 · Hazards" — the §4 titles from CHART_LAYER_TITLES (the one copy).
 */
export function starNavLevelLine(level: number): string {
  const added = layersAddedAt(level).map((l) => CHART_LAYER_TITLES[l]);
  return added.length > 0 ? `L${level} · ${added.join(' + ')}` : `L${level}`;
}

/** The next layer a captain would unlock, or null at the top. */
export function nextLockedLayer(level: number): ChartLayer | null {
  return CHART_LAYERS.find((l) => CHART_LAYER_MIN_LEVEL[l] > level) ?? null;
}

/**
 * The layers actually DRAWN: unlocked by the server AND switched on by the
 * captain. A chip the server did not unlock never draws, whatever the toggle
 * says — the client draws exactly what it is given (§4).
 */
export function visibleLayers(unlocked: ReadonlyArray<ChartLayer>, enabled: ReadonlySet<ChartLayer>): Set<ChartLayer> {
  const out = new Set<ChartLayer>();
  for (const l of unlocked) if (enabled.has(l)) out.add(l);
  return out;
}

/** Default chip set: every catalog layer on (pre-#609 React-state default). */
export const DEFAULT_ENABLED_LAYERS: ReadonlySet<ChartLayer> = new Set(CHART_LAYERS);

const KNOWN_LAYERS = new Set<string>(CHART_LAYERS);

/**
 * Parse AsyncStorage JSON for layer chips. `null` = missing/invalid → caller
 * keeps the default. An empty array is intentional (every chip off). Catalog
 * order is restored on serialize so the stored form stays stable.
 */
export function parseStoredLayers(raw: string | null | undefined): ReadonlySet<ChartLayer> | null {
  if (raw == null || raw === '') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const out = new Set<ChartLayer>();
    for (const x of parsed) {
      if (typeof x === 'string' && KNOWN_LAYERS.has(x)) out.add(x as ChartLayer);
    }
    // Non-empty junk-only payload → treat as corrupt, not as "all off".
    if (parsed.length > 0 && out.size === 0) return null;
    return out;
  } catch {
    return null;
  }
}

/** Stable JSON array in catalog order for AsyncStorage. */
export function serializeLayers(enabled: ReadonlySet<ChartLayer>): string {
  return JSON.stringify(CHART_LAYERS.filter((l) => enabled.has(l)));
}

export function sameLayerSet(a: ReadonlySet<ChartLayer>, b: ReadonlySet<ChartLayer>): boolean {
  if (a.size !== b.size) return false;
  for (const l of a) if (!b.has(l)) return false;
  return true;
}
