import React, { useEffect, useMemo } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { chartStore, sendPanelOpenOnce, useChart, type ChartStore } from '../../../services/chart';
import { COLORS, RADIUS, SPACING, TEXT } from '../../theme';
import { visibleLayers } from '../../utils/chart/layers';
import { sweepSummary, trailFor } from '../../utils/chart/trail';
import { formatAge } from '../../utils/chart/age';
import type { ChartOverlay } from '../../utils/chart/route';
import { EmptyState, ErrorState, Panel } from '../ui';
import { ChartCanvas } from './ChartCanvas';
import { LayerChips } from './LayerChips';
import { ColourModeToggle, useChartColourMode } from './colourMode';
import { useLayerToggles } from './layerToggles';

export { useLayerToggles } from './layerToggles';

/**
 * ChartPanel (3.0 E11 leg 2, starnav-spec v1.0 §5) — the Nav tab's STARNAV
 * 2002 Panel behind the locked `nav.starnav` registry key. Title carries the
 * effective level ("STARNAV 2002 v3"; v0 = "STARNAV 2002" + the install
 * hint), the header value is the sweep summary ("12 sectors · 2 hostile"),
 * layer chips sit above a card-height viewport centred on me, and ⤢ expands
 * to the full-screen ChartScreen. Collapsible, never hideable (the registry
 * says locked). StarNav 0 still draws the chart + trail — the device buys
 * sight, not the map (§1 goal 4).
 */
export interface ChartPanelProps {
  store?: ChartStore;
  onExpand: () => void;
  onSectorPress?: (sectorNumber: number) => void;
  /** Leg 3: planned route + scan rings drawn over the chart. */
  overlay?: ChartOverlay | null;
  height?: number;
  testID?: string;
}

export const INSTALL_HINT = 'Install StarNav at a Starport to see what’s around you — 100,000 cr';
const CARD_HEIGHT = 260;
const PANEL_ZOOM = 1;

export function starNavTitle(level: number): string {
  return level > 0 ? `STARNAV 2002 v${level}` : 'STARNAV 2002';
}

/** Mounted only inside the expanded panel body: "the captain saw the chart" (§7, once per session). */
const PanelOpenBeacon: React.FC = () => {
  useEffect(() => {
    sendPanelOpenOnce();
  }, []);
  return null;
};

export const ChartPanel: React.FC<ChartPanelProps> = ({ store = chartStore, onExpand, onSectorPress, overlay, height = CARD_HEIGHT, testID }) => {
  const chart = useChart(store);
  // Telemetry only for THE live chart — the gallery's fixture store never reports.
  const live = store === chartStore;
  const [enabled, toggle] = useLayerToggles(live);
  const [colourMode] = useChartColourMode();
  const meta = chart.meta;
  const level = meta?.level ?? 0;
  const unlocked = meta?.layersUnlocked ?? ['chart', 'trail'];
  const layers = useMemo(() => visibleLayers(unlocked, enabled), [unlocked, enabled]);
  const trail = useMemo(() => (meta ? trailFor(chart.sectors, meta.me.sector) : []), [chart.sectors, meta]);
  // Minute-bucketed clock: the age bands move slowly; the canvas should not re-render per render.
  const now = Math.floor(Date.now() / 60_000) * 60_000;

  const value = meta ? sweepSummary(meta.sweep, level, chart.sectors.length) : chart.status === 'loading' ? 'charting…' : undefined;
  const footer = meta
    ? `${chart.sectors.length.toLocaleString()} sectors charted · sweep ${formatAge(meta.asOf, Date.now())} · tap a sector`
    : undefined;

  return (
    <Panel
      title={starNavTitle(level)}
      emoji="🛰️"
      value={value}
      subtitle={meta && level <= 0 ? INSTALL_HINT : undefined}
      accent="info"
      collapsible
      storageKey="nav.starnav"
      panelKey="nav.starnav"
      footer={footer}
      headerRight={
        <TouchableOpacity onPress={onExpand} style={styles.expand} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }} accessibilityRole="button" accessibilityLabel="Expand the chart">
          <Text style={styles.expandIcon}>⤢</Text>
        </TouchableOpacity>
      }
      testID={testID}
    >
      {live ? <PanelOpenBeacon /> : null}
      {chart.status === 'error' && !meta ? (
        <ErrorState message={chart.error ?? 'Chart failed to load'} onRetry={() => void store.load()} />
      ) : !meta ? (
        <View style={[styles.viewport, { height }]}>
          <Text style={styles.loading}>Charting…</Text>
        </View>
      ) : (
        <>
          <View style={styles.chipRow}>
            <ColourModeToggle style={styles.modeToggle} />
            <LayerChips unlocked={unlocked} enabled={enabled} onToggle={toggle} style={styles.layerChips} />
          </View>
          <View style={[styles.viewport, { height }]}>
            <ChartCanvas
              sectors={chart.sectors}
              byNumber={chart.byNumber}
              me={meta.me}
              range={meta.range}
              sweep={meta.sweep}
              layers={layers}
              trail={trail}
              now={now}
              initialZoom={PANEL_ZOOM}
              onSectorPress={onSectorPress}
              overlay={overlay}
              colourMode={colourMode}
            />
            {chart.sectors.length === 0 ? (
              <View style={styles.emptyOverlay} pointerEvents="none">
                <EmptyState text="Nothing charted yet — every sector you visit is drawn here." />
              </View>
            ) : null}
          </View>
        </>
      )}
    </Panel>
  );
};

const styles = StyleSheet.create({
  chipRow: { flexDirection: 'row', alignItems: 'center', marginBottom: SPACING.SM },
  modeToggle: { flexGrow: 0, flexShrink: 0, paddingRight: SPACING.XS, marginRight: SPACING.XS, borderRightWidth: 1, borderRightColor: COLORS.BORDER },
  layerChips: { flex: 1, marginBottom: 0 },
  viewport: { borderRadius: RADIUS.SM, overflow: 'hidden', backgroundColor: COLORS.BACKGROUND, borderWidth: 1, borderColor: COLORS.BORDER },
  loading: { ...TEXT.ROW_DETAIL, fontStyle: 'italic', padding: SPACING.MD },
  emptyOverlay: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center', paddingHorizontal: SPACING.LG },
  expand: { width: 28, height: 28, alignItems: 'center', justifyContent: 'center', marginLeft: SPACING.SM },
  expandIcon: { color: COLORS.TEAL, fontSize: 16, fontWeight: '700' },
});
