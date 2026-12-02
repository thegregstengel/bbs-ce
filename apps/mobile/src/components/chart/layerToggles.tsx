import { useCallback, useSyncExternalStore } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { ChartLayer } from '@bbs/contracts/schemas';
import { sendChartEvent } from '../../../services/chart';
import {
  DEFAULT_ENABLED_LAYERS,
  parseStoredLayers,
  sameLayerSet,
  serializeLayers,
} from '../../utils/chart/layers';

/**
 * Chart layer chip toggles — remembered per DEVICE in AsyncStorage
 * (`chart.layerToggles.v1`), shared by the Nav panel and the full-screen
 * chart so flipping one flips both and a remount on sector move keeps the
 * captain's selection (#609). Default = every catalog layer on.
 */
export const LAYER_TOGGLES_STORAGE_KEY = 'chart.layerToggles.v1';

let enabled: ReadonlySet<ChartLayer> = DEFAULT_ENABLED_LAYERS;
let hydrated = false;
const listeners = new Set<() => void>();

function hydrate(): void {
  if (hydrated) return;
  hydrated = true;
  AsyncStorage.getItem(LAYER_TOGGLES_STORAGE_KEY)
    .then((raw) => {
      const parsed = parseStoredLayers(raw);
      if (parsed && !sameLayerSet(parsed, enabled)) {
        enabled = parsed;
        listeners.forEach((l) => l());
      }
    })
    .catch(() => undefined);
}

function persist(next: ReadonlySet<ChartLayer>): void {
  AsyncStorage.setItem(LAYER_TOGGLES_STORAGE_KEY, serializeLayers(next)).catch(() => undefined);
}

export const layerTogglesStore = {
  get(): ReadonlySet<ChartLayer> {
    hydrate();
    return enabled;
  },
  set(next: ReadonlySet<ChartLayer>): void {
    if (sameLayerSet(next, enabled)) return;
    enabled = next;
    listeners.forEach((l) => l());
    persist(next);
  },
  toggle(layer: ChartLayer): void {
    const next = new Set(enabled);
    if (next.has(layer)) next.delete(layer);
    else next.add(layer);
    layerTogglesStore.set(next);
  },
  force(layers: ReadonlyArray<ChartLayer>): void {
    if (layers.every((l) => enabled.has(l))) return;
    layerTogglesStore.set(new Set([...enabled, ...layers]));
  },
  subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  },
};

/**
 * The enabled-layer toggle set — shared by the Panel and the full screen.
 * `telemetry` (the live chart only, never the gallery fixture) sends
 * `nav.chartEvent({event:'layer'})` on every chip toggle (§7). `force` turns
 * layers on (e.g. Ports after an Exchange refresh).
 */
export function useLayerToggles(telemetry = false): [ReadonlySet<ChartLayer>, (l: ChartLayer) => void, (layers: ReadonlyArray<ChartLayer>) => void] {
  const current = useSyncExternalStore(layerTogglesStore.subscribe, layerTogglesStore.get, layerTogglesStore.get);
  const toggle = useCallback(
    (l: ChartLayer) => {
      if (telemetry) sendChartEvent({ event: 'layer', layer: l, on: !current.has(l) });
      layerTogglesStore.toggle(l);
    },
    [telemetry, current],
  );
  const force = useCallback((layers: ReadonlyArray<ChartLayer>) => {
    layerTogglesStore.force(layers);
  }, []);
  return [current, toggle, force];
}
