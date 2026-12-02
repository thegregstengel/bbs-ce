/**
 * Height budget for a centered modal card.
 *
 * A card whose content can grow without bound (a player's honors, insignia,
 * role tiers…) MUST have a bounded height, or its footer Close button slides
 * off-screen — on web there is no back button, so the player is trapped until
 * they refresh the tab. The card gets the window height minus the safe-area
 * insets and the overlay's vertical gutter; its body scrolls inside that.
 *
 * Pure (no RN imports) so it is unit-testable in the node vitest env.
 */
export interface VerticalInsets {
  top: number;
  bottom: number;
}

/** Never collapse the card below this, even on absurdly short windows. */
export const MIN_MODAL_CARD_HEIGHT = 240;

export function modalCardMaxHeight(
  windowHeight: number,
  insets: VerticalInsets,
  gutter: number,
): number {
  const available = windowHeight - insets.top - insets.bottom - gutter * 2;
  return Math.max(MIN_MODAL_CARD_HEIGHT, Math.floor(available));
}

/**
 * Safe-area insets, all four edges (the shape `useSafeAreaInsets()` returns).
 *
 * Android 15+ is edge-to-edge and RN 0.81 draws EVERY `<Modal>` under the
 * status bar and the gesture / 3-button nav bar (statusBarTranslucent and
 * navigationBarTranslucent are forced on). Anything a modal puts near an edge
 * must pad by these insets itself — React Native's own `SafeAreaView` is
 * iOS-only and does nothing on Android.
 */
export interface EdgeInsets extends VerticalInsets {
  left: number;
  right: number;
}

/**
 * Padding for a full-window overlay that centers a card: the gutter plus the
 * inset on every edge, so the card never slides under a system bar, a notch,
 * or (landscape) a side cutout / side nav bar.
 */
export function overlayInsetPadding(insets: EdgeInsets, gutter: number) {
  return {
    paddingTop: gutter + insets.top,
    paddingBottom: gutter + insets.bottom,
    paddingLeft: gutter + insets.left,
    paddingRight: gutter + insets.right,
  };
}

/**
 * Padding for a bottom sheet (overlay justified to `flex-end`): the sheet's
 * own padding plus the bottom and side insets, so its last row clears the
 * nav bar. The top is left alone — a sheet capped below 100% never reaches
 * the status bar.
 */
export function sheetInsetPadding(insets: EdgeInsets, base: number) {
  return {
    paddingBottom: base + insets.bottom,
    paddingLeft: base + insets.left,
    paddingRight: base + insets.right,
  };
}

/**
 * Soft-keyboard occlusion on web: layout viewport minus the visible
 * visualViewport (and its offsetTop when the browser pans).
 * Pure helper for `useKeyboardHeight` — RN web does not fire keyboard events.
 */
export function webKeyboardOcclusion(
  layoutHeight: number,
  visualHeight: number,
  visualOffsetTop: number,
): number {
  return Math.max(0, Math.floor(layoutHeight - visualHeight - visualOffsetTop));
}

/**
 * Bottom-sheet body cap: window minus the top inset and any open keyboard,
 * then `maxHeightFraction`. Used so a lifted sheet (overlay paddingBottom =
 * keyboard) still fits above the IME instead of growing under it.
 */
export function sheetBodyMaxHeight(
  windowHeight: number,
  topInset: number,
  maxHeightFraction: number,
  keyboardHeight = 0,
): number {
  const kb = Math.max(0, keyboardHeight);
  const available = Math.max(0, windowHeight - topInset - kb);
  return Math.max(0, Math.floor(available * maxHeightFraction));
}
