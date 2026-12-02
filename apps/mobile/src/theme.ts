/**
 * theme.ts — THE one copy of the mobile design tokens (3.0 E1, #507).
 *
 * Every colour, radius, spacing step and title size the client draws comes
 * from here. The raw-hex ratchet test (components/ui/__tests__) stops new
 * literals from appearing anywhere else and only lets existing files shrink.
 *
 * The reference design is the Captain's Log card: `#112240` surface, 10px
 * radius, 12px padding, a 3px left accent whose COLOUR MEANS SOMETHING.
 */

export const COLORS = {
  // Brand
  PRIMARY: '#64ffda',
  SECONDARY: '#ff9999',
  SUCCESS: '#90cdf4',
  WARNING: '#f6e05e',
  DANGER: '#ff6b6b',

  // Backgrounds (darkest → lightest)
  BACKGROUND: '#0a192f',
  SURFACE_DEEP: '#112240', // the Panel / Captain's Log surface
  /** Modal / dialog cards — toward black (Discord #suggestions pop-up ask). */
  SURFACE_MODAL: '#050810',
  SURFACE: '#16213e',
  SURFACE_RAISED: '#1d3b53',
  BORDER: '#1e2a4a',

  // Text
  TEXT_PRIMARY: '#ccd6f6',
  TEXT_SECONDARY: '#8892b0',
  TEXT_TERTIARY: '#6a6a7e',
  TEXT_PLACEHOLDER: '#5a6a8a',
  TEXT_ON_PRIMARY: '#0a192f',

  // Accent family (see ACCENT for meanings)
  TEAL: '#64ffda',
  GOLD: '#ffd93d',
  RED: '#ff6b6b',
  PURPLE: '#bd93f9',
  BLUE: '#60a5fa',
  GREEN: '#4ade80',

  // Status
  ACTIVE: '#64ffda',
  INACTIVE: '#6a6a7e',

  // Scrims
  SCRIM: 'rgba(2, 8, 20, 0.7)',
  SCRIM_HEAVY: 'rgba(2, 12, 27, 0.85)',
} as const;

/**
 * Accent semantics (decision D2, 2026-10-19). A Panel or StatusBanner names
 * the MEANING, never the colour, so the palette can move without a sweep.
 */
export const ACCENT = {
  /** Information, progress, the neutral default. */
  info: COLORS.TEAL,
  /** Needs the captain: a step to finish, a claim to collect, a form to fill. */
  attention: COLORS.GOLD,
  /** Danger, hostility, destructive actions. */
  danger: COLORS.RED,
  /** Legend ranks, corporations, anomalies (wormholes). */
  legend: COLORS.PURPLE,
  /** Federation, control, port ownership. */
  federation: COLORS.BLUE,
  /** Money: stakes, bonds, income. */
  economy: COLORS.GREEN,
} as const;

export type AccentKey = keyof typeof ACCENT;

/**
 * Chart Control colouring (STARNAV memo reply 4, 2026-10-20) — one token per
 * `SectorControlState` from @bbs/contracts. Contested is a single purple
 * (blue + red read as one hue at every LOD, including the 1-px dots) rather
 * than a split fill.
 */
export const CONTROL = {
  /** Never visited, never resolved at poi or better. */
  unexplored: COLORS.TEXT_TERTIARY,
  /** Known, nobody holds it as far as you know. */
  explored: COLORS.GREEN,
  /** You or your corp hold something there (live). */
  mine: COLORS.BLUE,
  /** An enemy held something there when you last saw it. */
  enemy: COLORS.RED,
  /** Both. */
  contested: COLORS.PURPLE,
} as const;

/**
 * A token at reduced opacity — the ONE way to tint a surface with an accent
 * (`withAlpha(ACCENT.danger, 0.1)`), so no file spells out its own rgba().
 */
export function withAlpha(hex: string, alpha: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

export const RADIUS = {
  SM: 6,
  MD: 10, // Panel
  LG: 12, // sheets, modals
  PILL: 999,
} as const;

export const SPACING = {
  XS: 4,
  SM: 8,
  MD: 12,
  LG: 16,
  XL: 24,
  XXL: 32,
} as const;

/** ONE title scale. Panel title = 15/700; page title = 18/700; section = 12 dim. */
export const TEXT = {
  PAGE_TITLE: { fontSize: 18, fontWeight: '700' as const, color: COLORS.TEXT_PRIMARY },
  PANEL_TITLE: { fontSize: 15, fontWeight: '700' as const, color: COLORS.TEXT_PRIMARY },
  PANEL_VALUE: { fontSize: 13, fontWeight: '700' as const, color: COLORS.TEAL },
  SECTION: { fontSize: 12, fontWeight: '400' as const, color: COLORS.TEXT_SECONDARY },
  ROW_TITLE: { fontSize: 13, fontWeight: '600' as const, color: COLORS.TEXT_PRIMARY },
  ROW_DETAIL: { fontSize: 12, fontWeight: '400' as const, color: COLORS.TEXT_SECONDARY, lineHeight: 16 },
  BODY: { fontSize: 13, fontWeight: '400' as const, color: COLORS.TEXT_PRIMARY, lineHeight: 18 },
  DIM: { fontSize: 11, fontWeight: '400' as const, color: COLORS.TEXT_SECONDARY },
  PILL: { fontSize: 12, fontWeight: '700' as const, color: COLORS.GOLD },
  BUTTON: { fontSize: 14, fontWeight: '700' as const, color: COLORS.TEXT_ON_PRIMARY },
  MODAL_LABEL: { fontSize: 13, fontWeight: '600' as const, color: COLORS.TEXT_SECONDARY, letterSpacing: 1 },
} as const;

/** Legacy scale kept for the toasts; new code uses TEXT. */
export const TYPOGRAPHY = {
  HEADING_1: { fontSize: 24, fontWeight: '700' as const, lineHeight: 32 },
  HEADING_2: { fontSize: 20, fontWeight: '700' as const, lineHeight: 28 },
  HEADING_3: { fontSize: 18, fontWeight: '600' as const, lineHeight: 24 },
  BODY_LARGE: { fontSize: 18, fontWeight: '400' as const, lineHeight: 24 },
  BODY_MEDIUM: { fontSize: 16, fontWeight: '400' as const, lineHeight: 22 },
  BODY_SMALL: { fontSize: 14, fontWeight: '400' as const, lineHeight: 20 },
  BODY_BOLD: { fontSize: 16, fontWeight: '600' as const, lineHeight: 22 },
  BUTTON: { fontSize: 16, fontWeight: '600' as const, lineHeight: 20 },
  CAPTION: { fontSize: 12, fontWeight: '400' as const, lineHeight: 16 },
  CAPTION_BOLD: { fontSize: 12, fontWeight: '600' as const, lineHeight: 16 },
};

/** The Panel surface, shared by Panel, StatusBanner, Row pills and sheets. */
export const SURFACE = {
  panel: {
    backgroundColor: COLORS.SURFACE_DEEP,
    borderRadius: RADIUS.MD,
    padding: SPACING.MD,
  },
  sheet: {
    backgroundColor: COLORS.SURFACE_DEEP,
    borderTopLeftRadius: RADIUS.LG,
    borderTopRightRadius: RADIUS.LG,
    padding: SPACING.LG,
  },
  modal: {
    backgroundColor: COLORS.SURFACE_MODAL,
    borderRadius: RADIUS.LG,
    padding: SPACING.LG,
    width: '100%' as const,
    maxWidth: 480,
  },
} as const;

import { IS_HOSTED_STAGING } from '../services/hosted/devSurface';

/** The gallery and other dev-only surfaces show on local + staging, never prod. */
export const IS_DEV_SURFACE =
  typeof __DEV__ !== 'undefined' && __DEV__
    ? true
    : IS_HOSTED_STAGING;
