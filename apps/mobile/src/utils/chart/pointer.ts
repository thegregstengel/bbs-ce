/**
 * Chart pointer helpers (#579) — where a press landed, on every platform.
 *
 * On native, a Pressable's `onPress` event carries `locationX/Y` (relative to
 * the pressed view). On react-native-web, `onPress` fires from the DOM
 * `click` event and its `nativeEvent` is a plain `MouseEvent` — no
 * `locationX/Y` at all, so the chart used to bail and web taps did nothing.
 * There we derive the point from `clientX/Y` minus the pressed element's
 * bounding rect (offsetX/Y as a last resort).
 */
import type { Point } from './projection';

export interface PressNativeEvent {
  locationX?: unknown;
  locationY?: unknown;
  clientX?: unknown;
  clientY?: unknown;
  offsetX?: unknown;
  offsetY?: unknown;
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** The press point in the pressed view's own coordinates, or null when the event carries none. */
export function pressPoint(native: PressNativeEvent | null | undefined, rect?: { left: number; top: number } | null): Point | null {
  if (!native) return null;
  if (isNum(native.locationX) && isNum(native.locationY)) return { x: native.locationX, y: native.locationY };
  if (rect && isNum(native.clientX) && isNum(native.clientY)) return { x: native.clientX - rect.left, y: native.clientY - rect.top };
  if (isNum(native.offsetX) && isNum(native.offsetY)) return { x: native.offsetX, y: native.offsetY };
  return null;
}

/**
 * On web the browser still fires `click` at the end of a mouse drag (down
 * and up on the same element), so a pan would also "tap" whatever sector
 * sits under the release point. A press within this window of a pan/zoom
 * gesture that actually moved the camera is dropped.
 */
export const DRAG_PRESS_SUPPRESS_MS = 300;

export function suppressPressAfterDrag(lastDragAt: number | null, now: number, windowMs = DRAG_PRESS_SUPPRESS_MS): boolean {
  return lastDragAt != null && now - lastDragAt >= 0 && now - lastDragAt < windowMs;
}
