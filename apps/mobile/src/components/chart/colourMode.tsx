import React, { useSyncExternalStore } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { StyleProp, ViewStyle } from 'react-native';
import { SegmentedTabs } from '../ui';
import { CHART_COLOUR_MODES, COLOUR_MODE_LABELS, DEFAULT_COLOUR_MODE, isColourMode, type ChartColourMode } from '../../utils/chart/control';

/**
 * Chart colour mode (Control | Region) — remembered per DEVICE in
 * AsyncStorage (`chart.colourMode.v1`), shared by the Nav panel and the
 * full-screen chart so flipping one flips both. Default = Control.
 */
export const COLOUR_MODE_STORAGE_KEY = 'chart.colourMode.v1';

let mode: ChartColourMode = DEFAULT_COLOUR_MODE;
let hydrated = false;
const listeners = new Set<() => void>();

function hydrate(): void {
  if (hydrated) return;
  hydrated = true;
  AsyncStorage.getItem(COLOUR_MODE_STORAGE_KEY)
    .then((raw) => {
      if (isColourMode(raw) && raw !== mode) {
        mode = raw;
        listeners.forEach((l) => l());
      }
    })
    .catch(() => undefined);
}

export const colourModeStore = {
  get(): ChartColourMode {
    hydrate();
    return mode;
  },
  set(next: ChartColourMode): void {
    if (next === mode) return;
    mode = next;
    listeners.forEach((l) => l());
    AsyncStorage.setItem(COLOUR_MODE_STORAGE_KEY, next).catch(() => undefined);
  },
  subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => listeners.delete(l);
  },
};

export function useChartColourMode(): [ChartColourMode, (m: ChartColourMode) => void] {
  const m = useSyncExternalStore(colourModeStore.subscribe, colourModeStore.get, colourModeStore.get);
  return [m, colourModeStore.set];
}

const TABS = CHART_COLOUR_MODES.map((id) => ({ id, label: COLOUR_MODE_LABELS[id] }));

/** The Control | Region segmented chip pair that sits beside the layer chips. */
export const ColourModeToggle: React.FC<{ style?: StyleProp<ViewStyle> }> = ({ style }) => {
  const [m, setMode] = useChartColourMode();
  return <SegmentedTabs<ChartColourMode> tabs={TABS} active={m} onChange={setMode} variant="chips" style={[{ marginBottom: 0 }, style]} testID="chart-colour-mode" />;
};
