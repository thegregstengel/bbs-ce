/**
 * HeaderBar row 2 — the collapsed strip's items, as pure data (#588).
 *
 * The strip is ONE non-wrapping line: turns · credits · shields% · hull%.
 * It used to be a `flexWrap` row, which on a narrow phone (or a large
 * Android font scale) broke onto a second line the strip's measured height
 * did not always cover, so items went missing. Now the line is sized to fit:
 * narrow windows drop the "/max" from turns and tighten type + spacing, and
 * only the turns item may ellipsize — credits, shields and hull never shrink.
 */
import { SPACING } from '../../theme';

export const formatCredits = (amount: number): string => {
  if (amount >= 1000000) return `${(amount / 1000000).toFixed(1)}M`;
  if (amount >= 1000) return `${(amount / 1000).toFixed(1)}K`;
  return amount.toString();
};

/** Below this window width the strip goes compact (turns without "/max"). */
export const STRIP_COMPACT_BELOW = 400;
/** Below this window width the strip drops to the small type size. */
export const STRIP_SMALL_TYPE_BELOW = 360;

export type StripItemKey = 'turns' | 'credits' | 'shields' | 'hull';

export interface StripItem {
  key: StripItemKey;
  text: string;
  /** Only turns may shrink (ellipsize) — the rest always render in full. */
  canShrink: boolean;
}

export interface StripInput {
  turns: number;
  maxTurns?: number;
  credits: number;
  shieldPct: string | null;
  hullPct: string | null;
  windowWidth: number;
}

export interface StripLayout {
  items: StripItem[];
  fontSize: number;
  gap: number;
}

export function headerStripLayout({ turns, maxTurns, credits, shieldPct, hullPct, windowWidth }: StripInput): StripLayout {
  const compact = windowWidth < STRIP_COMPACT_BELOW;
  const small = windowWidth < STRIP_SMALL_TYPE_BELOW;
  const turnsText = maxTurns && !compact ? `${turns.toLocaleString()}/${maxTurns.toLocaleString()}` : turns.toLocaleString();
  const items: StripItem[] = [
    { key: 'turns', text: `⏳ ${turnsText}`, canShrink: true },
    { key: 'credits', text: `💰 ${formatCredits(credits)}`, canShrink: false },
  ];
  if (shieldPct) items.push({ key: 'shields', text: `🛡 ${shieldPct}`, canShrink: false });
  if (hullPct) items.push({ key: 'hull', text: `🔩 ${hullPct}`, canShrink: false });
  return { items, fontSize: small ? 12 : 13, gap: compact ? SPACING.SM : SPACING.MD };
}
