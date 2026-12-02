/**
 * Chart colours — every value is a theme token (the raw-hex ratchet forbids
 * literals here). Territory drives the node stroke, region the sweep tint.
 */
import { ACCENT, COLORS, withAlpha } from '../../theme';

export type Territory = 'federation' | 'pirate' | 'unincorporated' | string | null | undefined;

/** Federation → blue, pirate → red, anything else → the dim neutral. */
export function territoryColor(territory: Territory): string {
  switch (territory) {
    case 'federation':
      return ACCENT.federation;
    case 'pirate':
      return ACCENT.danger;
    default:
      return COLORS.TEXT_SECONDARY;
  }
}

/**
 * Region → tint for the sweep ring (§4 L1: "adjacent sectors drawn (region
 * colour)"). The six world regions from @bbs/domain REGIONS, core → rim.
 */
const REGION_COLOR: Readonly<Record<string, string>> = {
  fed_core: COLORS.BLUE,
  fed_space: COLORS.SUCCESS,
  inner: COLORS.TEAL,
  middle: COLORS.GREEN,
  outer: COLORS.GOLD,
  outer_rim: COLORS.PURPLE,
};

export function regionColor(region: string | null | undefined): string {
  return (region && REGION_COLOR[region]) || COLORS.TEXT_SECONDARY;
}

export function regionTint(region: string | null | undefined, alpha = 0.22): string {
  return withAlpha(regionColor(region), alpha);
}

/** The palette the canvas reads — one place, tokens only. */
export const CHART_COLORS = {
  background: COLORS.BACKGROUND,
  grid: withAlpha(COLORS.TEXT_SECONDARY, 0.08),
  link: withAlpha(COLORS.TEAL, 0.35),
  linkSweep: withAlpha(COLORS.TEAL, 0.7),
  node: COLORS.TEXT_SECONDARY,
  nodeFill: COLORS.SURFACE_RAISED,
  nodeVisitedFill: withAlpha(COLORS.TEAL, 0.18),
  nodeGhost: withAlpha(COLORS.TEXT_TERTIARY, 0.8),
  me: COLORS.TEAL,
  sweepRing: withAlpha(COLORS.TEAL, 0.35),
  trail: withAlpha(COLORS.GOLD, 0.7),
  favorite: COLORS.GOLD,
  note: COLORS.PURPLE,
  hazard: COLORS.WARNING,
  deployable: COLORS.SECONDARY,
  owned: ACCENT.economy,
  corp: ACCENT.legend,
  portHeld: ACCENT.federation,
  player: COLORS.TEAL,
  pirate: COLORS.RED,
  npc: COLORS.TEXT_SECONDARY,
  ghost: COLORS.TEXT_TERTIARY,
  label: COLORS.TEXT_PRIMARY,
  labelDim: COLORS.TEXT_SECONDARY,
  poi: COLORS.TEAL,
  search: COLORS.GOLD,
  /** Leg 3: a planned route (known hops solid, masked runs dashed) + its destination ring. */
  route: COLORS.WARNING,
  routeMasked: withAlpha(COLORS.WARNING, 0.6),
  /** Leg 3: the active-scan rings drawn while the captain picks a radius. */
  scanRing: withAlpha(COLORS.SECONDARY, 0.8),
  /** Leg 5: the price-memory badge on a quoted port (Ports layer, detail zoom). */
  price: COLORS.SUCCESS,
} as const;
