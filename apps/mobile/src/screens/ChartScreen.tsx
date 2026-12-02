import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Modal, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { ChartLayer } from '@bbs/contracts/schemas';
import { chartStore, sendChartEvent, useChart, type ChartStore } from '../../services/chart';
import { ChartCanvas, type ChartCanvasHandle } from '../components/chart/ChartCanvas';
import { LayerChips } from '../components/chart/LayerChips';
import { ColourModeToggle, useChartColourMode } from '../components/chart/colourMode';
import { starNavTitle, useLayerToggles } from '../components/chart/ChartPanel';
import { BottomSheet, Chips, ErrorState, Field, Note, Row, SubScreen } from '../components/ui';
import { COLORS, CONTROL, RADIUS, SPACING, TEXT } from '../theme';
import { AGE_BAND_LABELS, AGE_OPACITY, type AgeBand } from '../utils/chart/age';
import { CHART_COLORS } from '../utils/chart/colors';
import { CONTROL_MEANINGS, SECTOR_CONTROL_STATES } from '../utils/chart/control';
import { legendFor } from '../utils/chart/glyphs';
import { visibleLayers } from '../utils/chart/layers';
import { CHART_FILTERS, findInChart, RESULT_STRIP_LIMIT, resultLabel, type ChartFilter, type ChartSearchIndex } from '../utils/chart/search';
import { sweepSummary, trailFor } from '../utils/chart/trail';
import type { ChartOverlay } from '../utils/chart/route';

/**
 * ChartScreen (3.0 E11 leg 2, starnav-spec v1.0 §5) — the full-screen chart:
 * the whole known chart on true grid coordinates, the sweep painted live
 * around me, search (number · name · note · tag; filters + jumps to the
 * first match) with the filter chips the retired Explored / Favorites sheets
 * had (★ only · has port · has planet · has landmark · noted), layer chips (Trail is a layer), "centre on me", zoom
 * buttons (web has no pinch), fit-all, and a legend sheet. A SubScreen
 * page in a Modal (Android back closes), mounted like CaptainScreen.
 *
 * Tapping a sector calls `onSectorPress`; `overlay` lets the caller mount
 * the one SectorDetail sheet INSIDE this modal so it stacks above the chart
 * on every platform. `chartOverlay` draws the planned route / scan rings.
 */
export interface ChartScreenProps {
  visible: boolean;
  onClose: () => void;
  store?: ChartStore;
  onSectorPress?: (sectorNumber: number) => void;
  /** Names / note text the chart contract does not carry (NavScreen's sectorNotes). */
  searchIndex?: ChartSearchIndex;
  overlay?: React.ReactNode;
  /** Leg 3: planned route + scan rings drawn over the chart. */
  chartOverlay?: ChartOverlay | null;
  /** Leg 4: the search filter applied on open (SectorPanel's "Favorites (n)" → 'starred'). */
  initialFilter?: ChartFilter | null;
  /** Leg 4: layers switched on at open (the Exchange's price refresh → 'ports'). */
  forceLayers?: ReadonlyArray<ChartLayer>;
}

const DETAIL_SHAPES: Array<{ label: string; detail: string }> = [
  { label: 'ghost', detail: 'dotted outline — a number and a bearing, nothing else' },
  { label: 'empty', detail: 'outline — resolved, nothing there' },
  { label: 'poi', detail: 'outline + centre tick — something is there (Ports layer names it)' },
  { label: 'full / scan', detail: 'filled — contacts, hazards, deployables as of the date' },
];

export const ChartScreen: React.FC<ChartScreenProps> = ({ visible, onClose, store = chartStore, onSectorPress, searchIndex, overlay, chartOverlay, initialFilter = null, forceLayers }) => {
  const insets = useSafeAreaInsets();
  const chart = useChart(store);
  const live = store === chartStore;
  const [enabled, toggle, force] = useLayerToggles(live);
  const [colourMode] = useChartColourMode();
  const [filter, setFilter] = useState<ChartFilter | null>(initialFilter);
  // §7 telemetry: every open of the full screen (the live chart only). Each
  // open also takes the caller's filter + forced layers.
  useEffect(() => {
    if (!visible) return;
    if (live) sendChartEvent({ event: 'open', mode: 'full' });
    setFilter(initialFilter);
    if (forceLayers && forceLayers.length > 0) force(forceLayers);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);
  const [query, setQuery] = useState('');
  const [matchIndex, setMatchIndex] = useState(0);
  const [legend, setLegend] = useState(false);
  const canvas = useRef<ChartCanvasHandle>(null);

  const meta = chart.meta;
  const level = meta?.level ?? 0;
  const unlocked = meta?.layersUnlocked ?? ['chart', 'trail'];
  const layers = useMemo(() => visibleLayers(unlocked, enabled), [unlocked, enabled]);
  const trail = useMemo(() => (meta ? trailFor(chart.sectors, meta.me.sector) : []), [chart.sectors, meta]);
  const now = Math.floor(Date.now() / 60_000) * 60_000;

  const matches = useMemo(() => findInChart(chart.sectors, query, filter, searchIndex), [chart.sectors, query, filter, searchIndex]);
  const searching = query.length > 0 || filter != null;
  const highlight = useMemo(() => new Set(matches), [matches]);

  // Jump to the current match whenever the query or the ▸ index changes.
  useEffect(() => {
    if (matches.length === 0) return;
    const n = matches[Math.min(matchIndex, matches.length - 1)]!;
    const s = chart.byNumber.get(n);
    if (s && s.gridX != null && s.gridY != null) canvas.current?.centerOn(s.gridX, s.gridY, Math.max(canvas.current.getCamera().zoom, 0.9));
  }, [matches, matchIndex, chart.byNumber]);
  useEffect(() => setMatchIndex(0), [query, filter]);

  const nextMatch = useCallback(() => setMatchIndex((i) => (matches.length ? (i + 1) % matches.length : 0)), [matches.length]);
  const currentMatch = matches.length ? Math.min(matchIndex, matches.length - 1) : -1;
  // #579: a result chip centres the chart on it AND opens its sector card —
  // the Favorites list (★ only) without having to hit the dot.
  const pickResult = useCallback(
    (i: number) => {
      const n = matches[i];
      if (n == null) return;
      setMatchIndex(i);
      onSectorPress?.(n);
    },
    [matches, onSectorPress],
  );

  const visited = useMemo(() => chart.sectors.reduce((n, s) => n + (s.visited ? 1 : 0), 0), [chart.sectors]);
  const subtitle = meta ? `${chart.sectors.length.toLocaleString()} charted · ${visited.toLocaleString()} visited` : undefined;

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View style={[styles.root, { paddingTop: insets.top }]}>
        <SubScreen
          title={starNavTitle(level)}
          emoji="🛰️"
          subtitle={subtitle}
          value={meta ? sweepSummary(meta.sweep, level, chart.sectors.length) : undefined}
          onBack={onClose}
          backLabel="Nav"
          scroll={false}
          headerRight={
            <TouchableOpacity onPress={() => setLegend(true)} style={styles.iconBtn} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }} accessibilityRole="button" accessibilityLabel="Legend">
              <Text style={styles.icon}>ⓘ</Text>
            </TouchableOpacity>
          }
          testID="chart-screen"
        >
          {visible && (
            <View style={styles.body}>
              <View style={styles.searchRow}>
                <Field
                  flex
                  value={query}
                  onChangeText={setQuery}
                  placeholder="Search sector · name · note · tag"
                  autoCapitalize="none"
                  autoCorrect={false}
                  returnKeyType="search"
                  onSubmitEditing={nextMatch}
                  accessibilityLabel="Search the chart"
                />
                {searching ? (
                  <TouchableOpacity onPress={nextMatch} disabled={matches.length === 0} style={styles.matchBtn} accessibilityRole="button" accessibilityLabel="Next match">
                    <Text style={[styles.matchText, matches.length === 0 && styles.matchNone]}>
                      {matches.length === 0 ? 'no match' : `${Math.min(matchIndex, matches.length - 1) + 1}/${matches.length} ▸`}
                    </Text>
                  </TouchableOpacity>
                ) : null}
              </View>
              <Chips<ChartFilter>
                options={CHART_FILTERS}
                value={filter}
                onChange={(id) => setFilter((f) => (f === id ? null : id))}
                style={styles.filters}
              />
              {searching && matches.length > 0 ? (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  style={styles.results}
                  contentContainerStyle={styles.resultsContent}
                  keyboardShouldPersistTaps="handled"
                  testID="chart-results"
                >
                  {matches.slice(0, RESULT_STRIP_LIMIT).map((n, i) => {
                    const on = i === currentMatch;
                    const label = resultLabel(n, chart.byNumber.get(n), searchIndex);
                    return (
                      <TouchableOpacity
                        key={n}
                        onPress={() => pickResult(i)}
                        style={[styles.result, on && styles.resultOn]}
                        accessibilityRole="button"
                        accessibilityState={{ selected: on }}
                        accessibilityLabel={`Open sector ${label}`}
                      >
                        <Text style={[styles.resultText, on && styles.resultTextOn]} numberOfLines={1}>
                          {label}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                  {matches.length > RESULT_STRIP_LIMIT ? <Text style={styles.resultMore}>+{(matches.length - RESULT_STRIP_LIMIT).toLocaleString()} more · refine the search</Text> : null}
                </ScrollView>
              ) : null}
              <View style={styles.chipRow}>
                <ColourModeToggle style={styles.modeToggle} />
                <LayerChips unlocked={unlocked} enabled={enabled} onToggle={toggle} style={styles.layerChips} />
              </View>
              <View style={styles.canvasWrap}>
                {chart.status === 'error' && !meta ? (
                  <ErrorState message={chart.error ?? 'Chart failed to load'} onRetry={() => void store.load()} />
                ) : meta ? (
                  <ChartCanvas
                    ref={canvas}
                    sectors={chart.sectors}
                    byNumber={chart.byNumber}
                    me={meta.me}
                    range={meta.range}
                    sweep={meta.sweep}
                    layers={layers}
                    trail={trail}
                    highlight={searching ? highlight : undefined}
                    now={now}
                    initialZoom={0.8}
                    wheelZoom
                    onSectorPress={onSectorPress}
                    overlay={chartOverlay}
                    colourMode={colourMode}
                  />
                ) : (
                  <Text style={styles.loading}>Charting…</Text>
                )}
                <View style={styles.controls} pointerEvents="box-none">
                  <ControlButton label="⌖" hint="Centre on me" onPress={() => canvas.current?.centerOnMe()} />
                  <ControlButton label="＋" hint="Zoom in" onPress={() => canvas.current?.zoomBy(1.25)} />
                  <ControlButton label="－" hint="Zoom out" onPress={() => canvas.current?.zoomBy(0.8)} />
                  <ControlButton label="⤢" hint="Fit the whole chart" onPress={() => canvas.current?.fitAll()} />
                </View>
              </View>
              <Note style={styles.hint}>Drag to pan · pinch, scroll or ＋/－ to zoom · tap a sector (or a search result) for what the chart knows</Note>
            </View>
          )}
        </SubScreen>
        {overlay}
        <BottomSheet visible={legend} onClose={() => setLegend(false)} title="Chart legend" emoji="🛰️" subtitle={`Layers at ${starNavTitle(level)}`}>
          <Text style={styles.h}>Control{colourMode === 'control' ? '' : ' (switch to Control to see it)'}</Text>
          {SECTOR_CONTROL_STATES.map((st) => (
            <Row key={st} titleNode={<Text style={styles.legendRow}><Text style={{ color: CONTROL[st] }}>●</Text>  {CONTROL_MEANINGS[st]}</Text>} title={CONTROL_MEANINGS[st]} />
          ))}
          <Note>Blue is live — your own and your corp’s holdings. Red is as you last saw it: it is only updated when you see the sector again (visit, scan or sweep), and fades as the sighting ages.</Note>
          <Text style={styles.h}>Sectors</Text>
          {DETAIL_SHAPES.map((d) => (
            <Row key={d.label} pill={d.label} pillTone="dim" title={d.detail} />
          ))}
          <Text style={styles.h}>Marks</Text>
          {legendFor(layers).map((g) => (
            <Row key={g.kind} titleNode={<Text style={styles.legendRow}><Text style={{ color: g.color }}>{g.char}</Text>  {g.label}</Text>} title={g.label} />
          ))}
          <Row titleNode={<Text style={styles.legendRow}><Text style={{ color: COLORS.GREEN }}>○</Text>  your planet · <Text style={{ color: COLORS.PURPLE }}>◌</Text>  corp planet · <Text style={{ color: COLORS.BLUE }}>▪</Text>  port you hold</Text>} title="ownership" />
          {layers.has('ports') ? (
            <Row titleNode={<Text style={styles.legendRow}><Text style={{ color: CHART_COLORS.price }}>$</Text>  last-known prices — tap the sector for the board</Text>} title="prices" />
          ) : null}
          <Text style={styles.h}>Intel age (live layers fade)</Text>
          {(Object.keys(AGE_OPACITY) as AgeBand[]).map((b) => (
            <Row key={b} title={AGE_BAND_LABELS[b]} value={`${Math.round(AGE_OPACITY[b] * 100)}%`} />
          ))}
          <Note>Static facts — links, what is there, region — never fade. Contacts, hazards and deployables are drawn as of the date they were seen.</Note>
        </BottomSheet>
      </View>
    </Modal>
  );
};

const ControlButton: React.FC<{ label: string; hint: string; onPress: () => void }> = ({ label, hint, onPress }) => (
  <TouchableOpacity onPress={onPress} style={styles.control} accessibilityRole="button" accessibilityLabel={hint}>
    <Text style={styles.controlText}>{label}</Text>
  </TouchableOpacity>
);

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: COLORS.BACKGROUND },
  body: { flex: 1, paddingHorizontal: SPACING.LG, paddingTop: SPACING.SM },
  searchRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.SM, marginBottom: SPACING.SM },
  matchBtn: { paddingHorizontal: SPACING.SM, paddingVertical: 6 },
  matchText: { ...TEXT.PANEL_VALUE },
  matchNone: { color: COLORS.TEXT_SECONDARY },
  chipRow: { flexDirection: 'row', alignItems: 'center', marginBottom: SPACING.SM },
  modeToggle: { flexGrow: 0, flexShrink: 0, paddingRight: SPACING.XS, marginRight: SPACING.XS, borderRightWidth: 1, borderRightColor: COLORS.BORDER },
  layerChips: { flex: 1, marginBottom: 0 },
  filters: { marginBottom: SPACING.XS },
  results: { flexGrow: 0, flexShrink: 0, marginBottom: SPACING.SM },
  resultsContent: { flexDirection: 'row', alignItems: 'center' },
  result: { paddingVertical: 5, paddingHorizontal: 10, borderRadius: RADIUS.PILL, backgroundColor: COLORS.SURFACE_DEEP, borderWidth: 1, borderColor: COLORS.BORDER, marginRight: 6, maxWidth: 220, minWidth: 0 },
  resultOn: { borderColor: COLORS.TEAL, backgroundColor: COLORS.SURFACE_RAISED },
  resultText: { color: COLORS.TEXT_SECONDARY, fontSize: 12, fontWeight: '600', minWidth: 0 },
  resultTextOn: { color: COLORS.TEAL },
  resultMore: { ...TEXT.ROW_DETAIL, fontStyle: 'italic', paddingHorizontal: SPACING.XS },
  canvasWrap: { flex: 1, borderRadius: RADIUS.MD, overflow: 'hidden', borderWidth: 1, borderColor: COLORS.BORDER, backgroundColor: COLORS.BACKGROUND, minHeight: 200 },
  loading: { ...TEXT.ROW_DETAIL, fontStyle: 'italic', padding: SPACING.MD },
  controls: { position: 'absolute', right: SPACING.SM, bottom: SPACING.SM, gap: 6 },
  control: { width: 36, height: 36, borderRadius: RADIUS.SM, backgroundColor: COLORS.SURFACE_DEEP, borderWidth: 1, borderColor: COLORS.BORDER, alignItems: 'center', justifyContent: 'center' },
  controlText: { color: COLORS.TEAL, fontSize: 16, fontWeight: '700' },
  hint: { marginBottom: SPACING.SM },
  iconBtn: { width: 28, height: 28, alignItems: 'center', justifyContent: 'center', marginLeft: SPACING.SM },
  icon: { color: COLORS.TEAL, fontSize: 16, fontWeight: '700' },
  h: { ...TEXT.SECTION, marginTop: SPACING.MD, marginBottom: 2, textTransform: 'uppercase', letterSpacing: 1 },
  legendRow: { ...TEXT.ROW_TITLE },
});
