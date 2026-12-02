/**
 * Route + scan-ring overlays (3.0 E11 leg 3, starnav-spec v1.0 §6) — PURE.
 *
 * A planned route is `warpPreview.routeMasked`: hops after the current
 * sector, destination last, unvisited hops as null (#501 — the server never
 * names a corridor you have not flown). The chart can only place hops it
 * knows, so the route is drawn as segments between KNOWN hops; a run of
 * masked hops between two known ones collapses into ONE dashed segment
 * labelled with how many hops it hides. Nothing about a masked hop (its
 * number, its position) is ever inferred.
 */

export interface RouteOverlay {
  from: number;
  /** warpPreview.routeMasked (null = masked hop). */
  hops: ReadonlyArray<number | null>;
}

export interface RouteSegment {
  a: number;
  b: number;
  /** True when the segment stands in for ≥1 masked hops (drawn dashed). */
  masked: boolean;
  /** Masked hops this segment hides (0 for a plain hop). */
  hidden: number;
}

/** What the canvas draws on top of the chart. */
export interface ChartOverlay {
  route?: RouteOverlay | null;
  /** Active-scan rings 1..n around me while the captain picks a radius. */
  scanRings?: number | null;
}

export function routeSegments(route: RouteOverlay): RouteSegment[] {
  const out: RouteSegment[] = [];
  let prev = route.from;
  let hidden = 0;
  for (const hop of route.hops) {
    if (hop == null || hop < 0) {
      hidden += 1;
      continue;
    }
    out.push({ a: prev, b: hop, masked: hidden > 0, hidden });
    prev = hop;
    hidden = 0;
  }
  // A route never ends masked (the destination is the target), but if it
  // did, the tail is simply not drawn — no position is invented for it.
  return out;
}

/** "412 → ? → ? → 97" — the printed route, masked hops as "?". */
export function routeText(route: RouteOverlay): string {
  return [route.from, ...route.hops].map((n) => (n == null || n < 0 ? '?' : String(n))).join(' → ');
}

/** Ring radii to draw for a picked scan radius (1..n, capped at 3). */
export function scanRingRadii(radius: number | null | undefined): number[] {
  const n = Math.max(0, Math.min(3, Math.floor(radius ?? 0)));
  return Array.from({ length: n }, (_, i) => i + 1);
}
