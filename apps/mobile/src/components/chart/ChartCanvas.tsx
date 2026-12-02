import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import {
  Animated,
  PanResponder,
  Platform,
  Pressable,
  StyleSheet,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent,
  type PanResponderGestureState,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Svg, { Circle, G, Line, Path, Polygon, Polyline, Rect, Text as SvgText } from 'react-native-svg';
import type { ChartLayer, ChartSector, ScannerOutput } from '@bbs/contracts/schemas';
import { ageOpacity, formatAge } from '../../utils/chart/age';
import { CHART_COLORS, regionTint, territoryColor } from '../../utils/chart/colors';
import { controlPaint, DEFAULT_COLOUR_MODE, type ChartColourMode } from '../../utils/chart/control';
import { contactGlyphs, cornerMarks, glyphsFor, type Glyph } from '../../utils/chart/glyphs';
import { labelText, pickLabels } from '../../utils/chart/labels';
import { priceBadge } from '../../utils/chart/prices';
import { routeSegments, scanRingRadii, type ChartOverlay } from '../../utils/chart/route';
import {
  BASE_CELL,
  boundsOf,
  cameraToFit,
  cellSize,
  clampZoom,
  commitGesture,
  cull,
  hitTest,
  lodFor,
  nodeRadius,
  project,
  visibleBounds,
  zoomCameraAt,
  type Camera,
  type Point,
  type Viewport,
} from '../../utils/chart/projection';
import { bearingAngle, linkPairs } from '../../utils/chart/trail';
import { pressPoint, suppressPressAfterDrag } from '../../utils/chart/pointer';

/**
 * ChartCanvas (3.0 E11 leg 2, starnav-spec v1.0 §3.3 / §4 / §5) — the chart
 * on TRUE grid coordinates. Grown from DenseSectorMapModal's layout: an
 * Animated pan/scale rides the gesture natively, and on release the gesture
 * folds into the camera (`commitGesture`) so the SVG re-lays at identity and
 * re-culls. One Pressable + `hitTest` answers taps (no per-node pressables).
 *
 * Draws, by detail: ghost = dotted outline · empty = outline · poi = outline
 * + centre tick (+ POI glyphs under the ports layer) · full/scan = filled.
 * Links between known pairs; the live sweep painted around `me` (halo + region
 * tint + range ring + ghost ring); trail polyline; ★ / note / owned / corp /
 * ports-held corner marks; hazard + deployables glyphs; contacts (sweep =
 * live, chart = aged). Age is opacity on the LIVE layers only.
 *
 * Performance: cull to the padded viewport; three LODs (dots = one Path per
 * fill class, nodes = outlines, detail = glyphs + labels); labels capped.
 */
export interface ChartCanvasHandle {
  centerOn(gx: number, gy: number, zoom?: number): void;
  centerOnMe(): void;
  zoomBy(factor: number): void;
  fitAll(): void;
  /** Frame these sectors (plus me) — the planned route. */
  fitSectors(numbers: ReadonlyArray<number>): void;
  getCamera(): Camera;
}

export interface ChartCanvasProps {
  sectors: ReadonlyArray<ChartSector>;
  byNumber: ReadonlyMap<number, ChartSector>;
  me: { sector: number; gridX: number | null; gridY: number | null };
  range: number;
  sweep?: ScannerOutput;
  /** Layers actually drawn (unlocked ∩ enabled). */
  layers: ReadonlySet<ChartLayer>;
  /** Trail sector numbers, oldest → newest (ends at me). */
  trail: ReadonlyArray<number>;
  /** Search matches — drawn with a gold ring. */
  highlight?: ReadonlySet<number>;
  /** Clock for the age bands (round it so the canvas does not re-render per tick). */
  now: number;
  initialZoom?: number;
  /** Web: mouse wheel zooms (off inside a scrolling panel). */
  wheelZoom?: boolean;
  onSectorPress?: (sectorNumber: number) => void;
  /**
   * Leg 3 overlays: a planned route (known hops solid, masked runs dashed —
   * #501) and the active-scan rings while a radius is being picked.
   */
  overlay?: ChartOverlay | null;
  /**
   * 'control' (default): grey unexplored · green explored · blue mine · red
   * enemy (as last seen, fading with age) · purple contested. 'region':
   * the territory stroke + region sweep tint.
   */
  colourMode?: ChartColourMode;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

const DEFAULT_ZOOM = 1;
const SHIP = (x: number, y: number, s: number) => `${x},${y - s} ${x + s * 0.85},${y + s * 0.85} ${x},${y + s * 0.4} ${x - s * 0.85},${y + s * 0.85}`;

function touchDistance(touches: ReadonlyArray<{ pageX: number; pageY: number }>): number {
  const a = touches[0]!;
  const b = touches[1]!;
  return Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY);
}

export const ChartCanvas = forwardRef<ChartCanvasHandle, ChartCanvasProps>(function ChartCanvas(
  { sectors, byNumber, me, range, sweep, layers, trail, highlight, now, initialZoom = DEFAULT_ZOOM, wheelZoom = false, onSectorPress, overlay, colourMode = DEFAULT_COLOUR_MODE, style, testID },
  ref,
) {
  const [viewport, setViewport] = useState<Viewport>({ width: 0, height: 0 });
  const meGrid = useMemo<Point>(() => {
    const row = byNumber.get(me.sector);
    return { x: me.gridX ?? row?.gridX ?? 0, y: me.gridY ?? row?.gridY ?? 0 };
  }, [byNumber, me]);
  const [camera, setCameraState] = useState<Camera>({ cx: meGrid.x, cy: meGrid.y, zoom: clampZoom(initialZoom) });
  const cameraRef = useRef(camera);
  const setCamera = useCallback((c: Camera) => {
    cameraRef.current = c;
    setCameraState(c);
  }, []);

  // Follow `me` when the captain moves (the panel is "centred on me").
  const lastMe = useRef(me.sector);
  useEffect(() => {
    if (lastMe.current !== me.sector) {
      lastMe.current = me.sector;
      setCamera({ ...cameraRef.current, cx: meGrid.x, cy: meGrid.y });
    }
  }, [me.sector, meGrid, setCamera]);

  // ── Gesture: Animated during, commit on release ──
  const pan = useRef(new Animated.ValueXY({ x: 0, y: 0 })).current;
  const scale = useRef(new Animated.Value(1)).current;
  const gesture = useRef({ scale: 1, pinchStart: 0, pinchBase: 1, dx: 0, dy: 0 });
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  // Web (#579): when the last pan/pinch that actually moved the camera ended.
  const lastDragAt = useRef<number | null>(null);

  const commit = useCallback(() => {
    const g = gesture.current;
    if (g.dx !== 0 || g.dy !== 0 || g.scale !== 1) lastDragAt.current = Date.now();
    const next = commitGesture(cameraRef.current, { x: g.dx, y: g.dy }, g.scale, viewportRef.current);
    g.scale = 1;
    g.pinchStart = 0;
    g.pinchBase = 1;
    g.dx = 0;
    g.dy = 0;
    pan.setValue({ x: 0, y: 0 });
    scale.setValue(1);
    setCamera(next);
  }, [pan, scale, setCamera]);

  const responder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponderCapture: (evt) => evt.nativeEvent.touches.length >= 2,
      onMoveShouldSetPanResponder: (_e, gs) => Math.abs(gs.dx) > 5 || Math.abs(gs.dy) > 5,
      onMoveShouldSetPanResponderCapture: (evt, gs) => evt.nativeEvent.touches.length >= 2 || Math.abs(gs.dx) > 8 || Math.abs(gs.dy) > 8,
      onPanResponderGrant: (evt: GestureResponderEvent) => {
        const t = evt.nativeEvent.touches;
        if (t.length >= 2) {
          gesture.current.pinchStart = touchDistance(t);
          gesture.current.pinchBase = gesture.current.scale;
        }
      },
      onPanResponderMove: (evt: GestureResponderEvent, gs: PanResponderGestureState) => {
        const t = evt.nativeEvent.touches;
        const g = gesture.current;
        if (t.length >= 2) {
          const d = touchDistance(t);
          if (g.pinchStart === 0) {
            g.pinchStart = d;
            g.pinchBase = g.scale;
            return;
          }
          const zoom = cameraRef.current.zoom;
          const target = g.pinchBase * (d / g.pinchStart);
          g.scale = clampZoom(zoom * target) / zoom;
          scale.setValue(g.scale);
        } else {
          g.pinchStart = 0;
          g.dx = gs.dx;
          g.dy = gs.dy;
          pan.setValue({ x: gs.dx, y: gs.dy });
        }
      },
      onPanResponderRelease: () => commit(),
      onPanResponderTerminate: () => commit(),
    }),
  ).current;

  // ── Imperative handle ──
  useImperativeHandle(
    ref,
    () => ({
      centerOn: (gx, gy, zoom) => setCamera({ cx: gx, cy: gy, zoom: clampZoom(zoom ?? cameraRef.current.zoom) }),
      centerOnMe: () => setCamera({ ...cameraRef.current, cx: meGrid.x, cy: meGrid.y }),
      zoomBy: (f) => setCamera(zoomCameraAt(cameraRef.current, f, viewportRef.current)),
      fitAll: () => {
        const b = boundsOf(sectors);
        if (b && viewportRef.current.width > 0) setCamera(cameraToFit(b, viewportRef.current));
      },
      fitSectors: (numbers) => {
        const pts = [...numbers, me.sector].map((n) => byNumber.get(n)).filter((s): s is ChartSector => !!s);
        const b = boundsOf(pts);
        if (b && viewportRef.current.width > 0) setCamera(cameraToFit(b, viewportRef.current, 0.2));
      },
      getCamera: () => cameraRef.current,
    }),
    [meGrid, sectors, setCamera, byNumber, me.sector],
  );

  const onLayout = useCallback((e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout;
    setViewport((v) => (v.width === width && v.height === height ? v : { width, height }));
  }, []);

  // ── Scene ──
  const sweepByNumber = useMemo(() => {
    const m = new Map<number, ScannerOutput['sectors'][number]>();
    if (layers.has('sweep') && sweep) for (const s of sweep.sectors) m.set(s.number, s);
    return m;
  }, [sweep, layers]);
  const sweepSet = useMemo(() => new Set(sweepByNumber.keys()), [sweepByNumber]);

  const culled = useMemo(() => (viewport.width > 0 ? cull(sectors, visibleBounds(camera, viewport, 0.5)) : []), [sectors, camera, viewport]);
  const lod = lodFor(camera.zoom);
  const cell = cellSize(camera.zoom);
  const r = nodeRadius(camera.zoom);

  const pos = useMemo(() => {
    const m = new Map<number, Point>();
    for (const s of culled) m.set(s.number, project(s.gridX as number, s.gridY as number, camera, viewport));
    return m;
  }, [culled, camera, viewport]);
  const at = useCallback(
    (n: number): Point | null => {
      const p = pos.get(n);
      if (p) return p;
      const s = byNumber.get(n);
      if (!s || s.gridX == null || s.gridY == null) return null;
      return project(s.gridX, s.gridY, camera, viewport);
    },
    [pos, byNumber, camera, viewport],
  );

  const mePos = project(meGrid.x, meGrid.y, camera, viewport);
  const labels = useMemo(() => (lod === 'detail' || lod === 'nodes' ? pickLabels(culled, camera.zoom, me.sector, sweepSet) : new Set<number>()), [culled, camera.zoom, me.sector, sweepSet, lod]);

  // Links — skipped at the dots LOD once the scene is dense (one Line per pair is the cost).
  const links = useMemo(() => {
    if (!layers.has('chart')) return [];
    if (lod === 'dots' && culled.length > 900) return [];
    return linkPairs(byNumber, culled);
  }, [layers, lod, culled, byNumber]);

  const dotPaths = useMemo(() => {
    if (lod !== 'dots') return null;
    const half = Math.max(0.9, cell * 0.33);
    // One Path per (fill, opacity) class — region mode: ghost / known / visited;
    // control mode: one per state (enemy split by its age band).
    const groups = new Map<string, { fill: string; opacity: number; d: string[] }>();
    for (const s of culled) {
      const p = pos.get(s.number)!;
      const d = `M${(p.x - half).toFixed(1)} ${(p.y - half).toFixed(1)}h${(half * 2).toFixed(1)}v${(half * 2).toFixed(1)}h${(-half * 2).toFixed(1)}z`;
      let fill: string;
      let opacity: number;
      if (colourMode === 'control') {
        const paint = controlPaint(s, now);
        fill = paint.colour;
        opacity = (s.detail === 'ghost' ? 0.6 : 0.85) * paint.strokeOpacity;
      } else if (s.detail === 'ghost') {
        fill = CHART_COLORS.nodeGhost;
        opacity = 0.6;
      } else if (s.visited) {
        fill = CHART_COLORS.me;
        opacity = 0.75;
      } else {
        fill = CHART_COLORS.node;
        opacity = 0.8;
      }
      const key = `${fill}|${opacity.toFixed(2)}`;
      const g = groups.get(key);
      if (g) g.d.push(d);
      else groups.set(key, { fill, opacity, d: [d] });
    }
    return [...groups.entries()].map(([key, g]) => ({ key, fill: g.fill, opacity: g.opacity, d: g.d.join('') }));
  }, [lod, culled, pos, cell, colourMode, now]);

  const trailPoints = useMemo(() => {
    if (!layers.has('trail') || trail.length < 2) return '';
    return trail
      .map((n) => at(n))
      .filter((p): p is Point => !!p)
      .map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`)
      .join(' ');
  }, [layers, trail, at]);

  const handlePress = useCallback(
    (e: GestureResponderEvent) => {
      if (!onSectorPress || viewport.width === 0) return;
      // Web: the browser fires `click` after a mouse drag too — not a tap.
      if (Platform.OS === 'web' && suppressPressAfterDrag(lastDragAt.current, Date.now())) return;
      // Web (#579): onPress carries a DOM MouseEvent (no locationX/Y) — derive
      // the point from clientX/Y against the pressed element's rect.
      const target = (e as unknown as { currentTarget?: { getBoundingClientRect?: () => { left: number; top: number } } }).currentTarget;
      const rect = Platform.OS === 'web' && typeof target?.getBoundingClientRect === 'function' ? target.getBoundingClientRect() : null;
      const point = pressPoint(e.nativeEvent as unknown as Parameters<typeof pressPoint>[0], rect);
      if (!point) return;
      const hit = hitTest(culled, point, cameraRef.current, viewport, Math.max(16, r + 8));
      if (hit) onSectorPress(hit.number);
    },
    [onSectorPress, culled, viewport, r],
  );

  const onWheel = useCallback(
    (e: { deltaY: number; clientX: number; clientY: number; currentTarget: { getBoundingClientRect(): { left: number; top: number } } }) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const factor = e.deltaY > 0 ? 0.85 : 1 / 0.85;
      setCamera(zoomCameraAt(cameraRef.current, factor, viewportRef.current, { x: e.clientX - rect.left, y: e.clientY - rect.top }));
    },
    [setCamera],
  );

  const fontGlyph = Math.max(7, Math.min(13, r * 1.05));
  const fontLabel = Math.max(8, Math.min(11, r * 0.9));

  const scene = useMemo(() => {
    if (viewport.width === 0) return null;
    const nodes: React.ReactNode[] = [];
    const marks: React.ReactNode[] = [];
    const texts: React.ReactNode[] = [];

    if (dotPaths) {
      for (const g of dotPaths) nodes.push(<Path key={`d-${g.key}`} d={g.d} fill={g.fill} opacity={g.opacity} />);
    } else {
      for (const s of culled) {
        const p = pos.get(s.number)!;
        const isMe = s.number === me.sector;
        const sw = sweepByNumber.get(s.number);
        const paint = colourMode === 'control' ? controlPaint(s, now) : null;
        const stroke = paint ? paint.colour : territoryColor(s.territory);
        const filled = s.detail === 'full' || s.detail === 'scan';
        const fill = paint
          ? paint.fillOpacity > 0
            ? paint.colour
            : 'none'
          : sw
            ? regionTint(s.region, 0.35)
            : filled
              ? s.visited
                ? CHART_COLORS.nodeVisitedFill
                : CHART_COLORS.nodeFill
              : s.visited
                ? CHART_COLORS.nodeVisitedFill
                : 'none';
        const dash = s.detail === 'ghost' ? '2 3' : undefined;
        nodes.push(
          <Circle
            key={`n${s.number}`}
            cx={p.x}
            cy={p.y}
            r={r}
            fill={fill}
            fillOpacity={paint ? paint.fillOpacity : undefined}
            stroke={isMe ? CHART_COLORS.me : stroke}
            strokeOpacity={paint && !isMe ? paint.strokeOpacity : undefined}
            strokeWidth={isMe ? 2 : sw ? 1.4 : s.detail === 'ghost' ? 0.8 : 1}
            strokeDasharray={dash}
            opacity={s.detail === 'ghost' ? 0.7 : 1}
          />,
        );
        if (sw) nodes.push(<Circle key={`h${s.number}`} cx={p.x} cy={p.y} r={r + 3} fill="none" stroke={CHART_COLORS.sweepRing} strokeWidth={1} />);
        if (highlight?.has(s.number)) nodes.push(<Circle key={`q${s.number}`} cx={p.x} cy={p.y} r={r + 5} fill="none" stroke={CHART_COLORS.search} strokeWidth={1.6} />);
        if (s.detail === 'poi' && !layers.has('ports')) nodes.push(<Circle key={`t${s.number}`} cx={p.x} cy={p.y} r={Math.max(1, r * 0.22)} fill={stroke} />);

        if (lod === 'detail') {
          const cm = cornerMarks(s, layers);
          if (cm.owned) marks.push(<Circle key={`o${s.number}`} cx={p.x} cy={p.y} r={r + 2.5} fill="none" stroke={CHART_COLORS.owned} strokeWidth={1.2} />);
          if (cm.corp) marks.push(<Circle key={`c${s.number}`} cx={p.x} cy={p.y} r={r + (cm.owned ? 5 : 2.5)} fill="none" stroke={CHART_COLORS.corp} strokeWidth={1.2} strokeDasharray="3 2" />);
          if (cm.portsHeld) marks.push(<Rect key={`ph${s.number}`} x={p.x - r - 2} y={p.y - r - 2} width={Math.max(3, r * 0.45)} height={Math.max(3, r * 0.45)} fill={CHART_COLORS.portHeld} />);
          if (cm.favorite) texts.push(<SvgText key={`f${s.number}`} x={p.x + r * 0.7} y={p.y - r * 0.5} fontSize={fontGlyph} fill={CHART_COLORS.favorite} fontFamily="sans-serif">★</SvgText>);
          if (cm.note) marks.push(<Circle key={`nt${s.number}`} cx={p.x + r * 0.8} cy={p.y + r * 0.8} r={Math.max(1.5, r * 0.25)} fill={CHART_COLORS.note} />);
          // Price memory (L3, leg 5): one "$" per priced sector, faded by its newest quote.
          if (layers.has('ports')) {
            const badge = priceBadge(s.prices, now);
            if (badge) texts.push(<SvgText key={`pr${s.number}`} x={p.x - r * 1.1} y={p.y - r * 0.5} fontSize={fontGlyph * 0.9} fill={CHART_COLORS.price} opacity={badge.opacity} textAnchor="middle" fontFamily="sans-serif" fontWeight="700">{badge.text}</SvgText>);
          }

          // Glyphs: sweep contacts are LIVE (full opacity); chart contacts/hazards fade with age.
          let glyphs: Glyph[] = glyphsFor(s, layers);
          if (sw && layers.has('contacts')) {
            glyphs = glyphs.filter((g) => g.layer !== 'contacts').concat(contactGlyphs(sw.playerCount, sw.npcCount, sw.hostileNpcCount));
          }
          if (glyphs.length > 0) {
            const shown = glyphs.slice(0, 4);
            const step = fontGlyph * 0.95;
            const x0 = p.x - ((shown.length - 1) * step) / 2;
            shown.forEach((g, i) => {
              const opacity = g.aged && !(sw && g.layer === 'contacts') ? ageOpacity(g.layer === 'contacts' ? s.live?.seenAt : s.seenAt, now) : 1;
              texts.push(
                <SvgText key={`g${s.number}-${g.kind}`} x={x0 + i * step} y={p.y + fontGlyph * 0.36} fontSize={fontGlyph} fill={g.color} opacity={opacity} textAnchor="middle" fontFamily="sans-serif">
                  {g.count > 1 ? `${g.char}${g.count}` : g.char}
                </SvgText>,
              );
            });
            // Traffic (L5): "last seen here N min ago" under aged contacts.
            if (layers.has('traffic') && !sw && s.live && glyphs.some((g) => g.layer === 'contacts')) {
              texts.push(
                <SvgText key={`age${s.number}`} x={p.x} y={p.y + r + fontLabel * 2.3} fontSize={fontLabel * 0.85} fill={CHART_COLORS.labelDim} textAnchor="middle" fontFamily="sans-serif">
                  {formatAge(s.live.seenAt, now)}
                </SvgText>,
              );
            }
          }
        } else if (s.favorite && layers.has('chart')) {
          marks.push(<Circle key={`f${s.number}`} cx={p.x + r} cy={p.y - r} r={Math.max(1.2, r * 0.3)} fill={CHART_COLORS.favorite} />);
        }

        if (labels.has(s.number)) {
          texts.push(
            <SvgText key={`l${s.number}`} x={p.x} y={p.y + r + fontLabel + 2} fontSize={fontLabel} fill={isMe ? CHART_COLORS.me : CHART_COLORS.label} textAnchor="middle" fontFamily="sans-serif" opacity={isMe ? 1 : 0.85}>
              {labelText(s, lod === 'detail')}
            </SvgText>,
          );
        }
      }
    }

    const lines = links.map(([a, b]) => {
      const pa = at(a);
      const pb = at(b);
      if (!pa || !pb) return null;
      const live = sweepSet.has(a) && sweepSet.has(b);
      return <Line key={`e${a}-${b}`} x1={pa.x} y1={pa.y} x2={pb.x} y2={pb.y} stroke={live ? CHART_COLORS.linkSweep : CHART_COLORS.link} strokeWidth={live ? 1 : 0.7} />;
    });

    // Ghost ring (contacts layer): a number and a bearing, one hop past the rim.
    const ghosts: React.ReactNode[] = [];
    if (layers.has('contacts') && layers.has('sweep') && sweep && lod !== 'dots') {
      const total = sweep.ghostContacts.length;
      const ringR = (range + 1.2) * cell;
      sweep.ghostContacts.forEach((g, i) => {
        const rank = sweep.ghostContacts.slice(0, i).filter((o) => o.bearing === g.bearing).length;
        const a = bearingAngle(g.bearing, i, total, rank);
        const x = mePos.x + Math.cos(a) * ringR;
        const y = mePos.y + Math.sin(a) * ringR;
        ghosts.push(
          <G key={`gh${g.number}`} opacity={0.8}>
            <Circle cx={x} cy={y} r={Math.max(4, r * 0.7)} fill="none" stroke={CHART_COLORS.ghost} strokeWidth={0.8} strokeDasharray="2 2" />
            <SvgText x={x} y={y + 3} fontSize={fontLabel} fill={CHART_COLORS.ghost} textAnchor="middle" fontFamily="sans-serif">?</SvgText>
            {lod === 'detail' ? (
              <SvgText x={x} y={y + r + fontLabel + 2} fontSize={fontLabel * 0.9} fill={CHART_COLORS.ghost} textAnchor="middle" fontFamily="sans-serif">{`${g.number} · ${g.bearing}`}</SvgText>
            ) : null}
          </G>,
        );
      });
    }

    // ── Leg 3 overlays ──
    const overlayNodes: React.ReactNode[] = [];
    for (const ring of scanRingRadii(overlay?.scanRings)) {
      overlayNodes.push(
        <Circle key={`sr${ring}`} cx={mePos.x} cy={mePos.y} r={(ring + 0.5) * cell} fill="none" stroke={CHART_COLORS.scanRing} strokeWidth={1.4} />,
      );
    }
    if (overlay?.route) {
      for (const seg of routeSegments(overlay.route)) {
        const pa = at(seg.a);
        const pb = at(seg.b);
        if (!pa || !pb) continue;
        overlayNodes.push(
          <Line
            key={`rt${seg.a}-${seg.b}`}
            x1={pa.x}
            y1={pa.y}
            x2={pb.x}
            y2={pb.y}
            stroke={seg.masked ? CHART_COLORS.routeMasked : CHART_COLORS.route}
            strokeWidth={seg.masked ? 1.6 : 2.2}
            strokeDasharray={seg.masked ? '5 4' : undefined}
            strokeLinecap="round"
          />,
        );
        if (seg.masked && lod !== 'dots') {
          overlayNodes.push(
            <SvgText key={`rq${seg.a}-${seg.b}`} x={(pa.x + pb.x) / 2} y={(pa.y + pb.y) / 2 - 4} fontSize={fontLabel} fill={CHART_COLORS.routeMasked} textAnchor="middle" fontFamily="sans-serif">
              {seg.hidden > 1 ? `?×${seg.hidden}` : '?'}
            </SvgText>,
          );
        }
      }
      const dest = overlay.route.hops[overlay.route.hops.length - 1];
      const pd = dest != null && dest >= 0 ? at(dest) : null;
      if (pd) overlayNodes.push(<Circle key="rt-dest" cx={pd.x} cy={pd.y} r={r + 6} fill="none" stroke={CHART_COLORS.route} strokeWidth={1.8} />);
    }

    const shipSize = Math.max(5, Math.min(12, r * 0.9));
    return (
      <>
        {layers.has('sweep') && sweep && range > 0 ? <Circle cx={mePos.x} cy={mePos.y} r={(range + 0.5) * cell} fill="none" stroke={CHART_COLORS.sweepRing} strokeWidth={0.8} strokeDasharray="3 5" /> : null}
        {lines}
        {trailPoints ? <Polyline points={trailPoints} fill="none" stroke={CHART_COLORS.trail} strokeWidth={1.4} strokeDasharray="4 3" strokeLinejoin="round" /> : null}
        {nodes}
        {marks}
        {ghosts}
        {overlayNodes}
        <Polygon points={SHIP(mePos.x, mePos.y, shipSize)} fill={CHART_COLORS.me} />
        {texts}
      </>
    );
  }, [viewport, dotPaths, culled, pos, me.sector, sweepByNumber, sweepSet, sweep, layers, highlight, lod, r, cell, range, mePos, links, at, trailPoints, labels, now, fontGlyph, fontLabel, overlay, colourMode]);

  const canvas = (
    <View style={[styles.root, style]} onLayout={onLayout} testID={testID} {...responder.panHandlers}>
      <Animated.View style={[styles.fill, { transform: [{ translateX: pan.x }, { translateY: pan.y }, { scale }] }]}>
        {viewport.width > 0 ? (
          <Svg width={viewport.width} height={viewport.height} viewBox={`0 0 ${viewport.width} ${viewport.height}`}>
            {scene}
          </Svg>
        ) : null}
      </Animated.View>
      <Pressable style={styles.fill} onPress={handlePress} accessibilityRole="image" accessibilityLabel="Star chart — tap a sector" />
    </View>
  );

  if (Platform.OS === 'web' && wheelZoom) {
    return React.createElement('div', { onWheel, style: { flex: 1, display: 'flex', minHeight: 0 } }, canvas);
  }
  return canvas;
});

const styles = StyleSheet.create({
  root: { flex: 1, overflow: 'hidden', backgroundColor: CHART_COLORS.background },
  fill: StyleSheet.absoluteFillObject,
});

export { BASE_CELL };
