/**
 * Grid → screen projection with pan/zoom (3.0 E11 leg 2). Pure maths, no RN.
 *
 * The chart draws on TRUE grid coordinates (`gridX` / `gridY`; Y grows
 * south, as the world generator lays it). A `Camera` is the grid point at
 * the viewport centre + a zoom; `BASE_CELL` px is one grid unit at zoom 1.
 */
export interface Camera {
  /** Grid coordinate at the viewport centre. */
  cx: number;
  cy: number;
  zoom: number;
}

export interface Viewport {
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface GridBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export const BASE_CELL = 44;
export const MIN_ZOOM = 0.08;
export const MAX_ZOOM = 3;

export function cellSize(zoom: number): number {
  return BASE_CELL * zoom;
}

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

export function project(gx: number, gy: number, camera: Camera, viewport: Viewport): Point {
  const cell = cellSize(camera.zoom);
  return {
    x: viewport.width / 2 + (gx - camera.cx) * cell,
    y: viewport.height / 2 + (gy - camera.cy) * cell,
  };
}

export function unproject(px: number, py: number, camera: Camera, viewport: Viewport): Point {
  const cell = cellSize(camera.zoom);
  return {
    x: camera.cx + (px - viewport.width / 2) / cell,
    y: camera.cy + (py - viewport.height / 2) / cell,
  };
}

/** Pan by a screen delta (drag right = camera moves left in grid space). */
export function panCamera(camera: Camera, dxPx: number, dyPx: number): Camera {
  const cell = cellSize(camera.zoom);
  return { cx: camera.cx - dxPx / cell, cy: camera.cy - dyPx / cell, zoom: camera.zoom };
}

/**
 * Zoom by `factor` keeping the grid point under `focal` (screen px) fixed —
 * the wheel / pinch rule. No focal = about the viewport centre.
 */
export function zoomCameraAt(camera: Camera, factor: number, viewport: Viewport, focal?: Point): Camera {
  const zoom = clampZoom(camera.zoom * factor);
  if (!focal) return { ...camera, zoom };
  const before = unproject(focal.x, focal.y, camera, viewport);
  const next: Camera = { ...camera, zoom };
  const after = unproject(focal.x, focal.y, next, viewport);
  return { cx: next.cx + (before.x - after.x), cy: next.cy + (before.y - after.y), zoom };
}

/**
 * Fold a finished gesture (Animated translate + scale about the viewport
 * centre) into the camera, so the SVG can be re-laid at identity transform.
 */
export function commitGesture(camera: Camera, translate: Point, scale: number, viewport: Viewport): Camera {
  const zoomed = zoomCameraAt(camera, scale, viewport);
  // A translate applied AFTER the scale moves the whole picture by px.
  return panCamera(zoomed, translate.x, translate.y);
}

/** Grid bounds visible in the viewport, padded by `marginFrac` of the viewport each side. */
export function visibleBounds(camera: Camera, viewport: Viewport, marginFrac = 0.5): GridBounds {
  const cell = cellSize(camera.zoom);
  const halfW = (viewport.width * (1 + 2 * marginFrac)) / 2 / cell;
  const halfH = (viewport.height * (1 + 2 * marginFrac)) / 2 / cell;
  return { minX: camera.cx - halfW, maxX: camera.cx + halfW, minY: camera.cy - halfH, maxY: camera.cy + halfH };
}

export function inBounds(gx: number, gy: number, b: GridBounds): boolean {
  return gx >= b.minX && gx <= b.maxX && gy >= b.minY && gy <= b.maxY;
}

/** Keep the sectors whose grid cell falls inside the bounds (drop the ungridded). */
export function cull<T extends { gridX: number | null; gridY: number | null }>(items: ReadonlyArray<T>, b: GridBounds): T[] {
  const out: T[] = [];
  for (const it of items) {
    if (it.gridX == null || it.gridY == null) continue;
    if (inBounds(it.gridX, it.gridY, b)) out.push(it);
  }
  return out;
}

/** Bounding box of a set of gridded points (null when none are gridded). */
export function boundsOf<T extends { gridX: number | null; gridY: number | null }>(items: ReadonlyArray<T>): GridBounds | null {
  let b: GridBounds | null = null;
  for (const it of items) {
    if (it.gridX == null || it.gridY == null) continue;
    if (!b) b = { minX: it.gridX, maxX: it.gridX, minY: it.gridY, maxY: it.gridY };
    else {
      if (it.gridX < b.minX) b.minX = it.gridX;
      if (it.gridX > b.maxX) b.maxX = it.gridX;
      if (it.gridY < b.minY) b.minY = it.gridY;
      if (it.gridY > b.maxY) b.maxY = it.gridY;
    }
  }
  return b;
}

/** A camera that frames `bounds` in the viewport with `padFrac` breathing room. */
export function cameraToFit(bounds: GridBounds, viewport: Viewport, padFrac = 0.1): Camera {
  const w = Math.max(1, bounds.maxX - bounds.minX + 1);
  const h = Math.max(1, bounds.maxY - bounds.minY + 1);
  const zoomX = (viewport.width * (1 - 2 * padFrac)) / (w * BASE_CELL);
  const zoomY = (viewport.height * (1 - 2 * padFrac)) / (h * BASE_CELL);
  return { cx: (bounds.minX + bounds.maxX) / 2, cy: (bounds.minY + bounds.maxY) / 2, zoom: clampZoom(Math.min(zoomX, zoomY)) };
}

/** Level of detail by zoom: dots (one path), nodes (outlines), detail (glyphs + labels). */
export type Lod = 'dots' | 'nodes' | 'detail';

export function lodFor(zoom: number): Lod {
  const cell = cellSize(zoom);
  if (cell < 9) return 'dots';
  if (cell < 22) return 'nodes';
  return 'detail';
}

/** Node radius in px for a zoom — a third of the cell, clamped so it never vanishes or bloats. */
export function nodeRadius(zoom: number): number {
  return Math.min(13, Math.max(1.5, cellSize(zoom) * 0.3));
}

/**
 * The sector under a tap: nearest gridded sector within `radiusPx` of the
 * screen point. One pressable + this beats 5,000 absolutely-positioned ones.
 */
export function hitTest<T extends { gridX: number | null; gridY: number | null }>(
  items: ReadonlyArray<T>,
  tap: Point,
  camera: Camera,
  viewport: Viewport,
  radiusPx = 18,
): T | null {
  const g = unproject(tap.x, tap.y, camera, viewport);
  const cell = cellSize(camera.zoom);
  const rGrid = radiusPx / cell;
  let best: T | null = null;
  let bestD = rGrid * rGrid;
  for (const it of items) {
    if (it.gridX == null || it.gridY == null) continue;
    const dx = it.gridX - g.x;
    const dy = it.gridY - g.y;
    const d = dx * dx + dy * dy;
    if (d <= bestD) {
      bestD = d;
      best = it;
    }
  }
  return best;
}
