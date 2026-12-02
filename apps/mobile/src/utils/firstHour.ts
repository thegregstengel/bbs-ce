/**
 * The first hour (#345 / #351 / #427) — pure client helpers: which tab a
 * session opens on, the Getting Started steps, and the copy for the Captain's
 * Log and the guided trade run. No game numbers live here: gate levels, XP,
 * pace and routes all arrive from the server (progression.nextUnlocks,
 * trade.routeHint) — this file only words them.
 */
import type { TradeRouteHintOutput } from '@bbs/contracts';

// ── #351: where a session lands ────────────────────────────────────────────

/** AsyncStorage key for the last bottom tab the captain was on. */
export const LAST_TAB_KEY = 'lastActiveTab';
/** A first session (nothing stored) opens on Nav — where the game is. */
export const FIRST_SESSION_TAB = 'nav';

/**
 * The tab to open on: the captain's last tab when we have one (returning
 * players keep their place), otherwise Nav. Before #351 every session opened
 * on Comms, so a brand-new captain's first screen was a chat feed.
 */
export function initialTab(stored: string | null | undefined, validTabs: readonly string[]): string {
  return stored && validTabs.includes(stored) ? stored : FIRST_SESSION_TAB;
}

// ── #427: Getting Started ──────────────────────────────────────────────────

export interface ChecklistInput {
  sectorsExplored: number;
  tradesCompleted: number;
  profitableSells: number;
  missionsCompleted: number;
  level: number;
  turnsRead: boolean;
}

export interface ChecklistStep {
  key: string;
  emoji: string;
  label: string;
  /** Where to do it — the first session can't be expected to know the tabs. */
  where?: string;
  done: boolean;
}

/**
 * The first-session checklist, in the order a new captain can actually do
 * it: fly, buy, sell for a profit, run a mission, reach L3 (the line the
 * #335 quitters never crossed). Every step reads a counter the server
 * really writes (player.me → seasonStats).
 */
export function checklistSteps(input: ChecklistInput): ChecklistStep[] {
  return [
    { key: 'move', emoji: '🧭', label: 'Fly to a new sector', where: 'Nav → Move to', done: input.sectorsExplored >= 1 },
    { key: 'buy', emoji: '🏪', label: 'Buy cargo at a port', where: 'Port tab → Trading Floor', done: input.tradesCompleted >= 1 },
    { key: 'sell', emoji: '💰', label: 'Sell it for a profit', where: 'follow the First Trade Run card', done: input.profitableSells >= 1 },
    { key: 'mission', emoji: '🎯', label: 'Finish a mission and claim it', where: 'Ship → Missions', done: input.missionsCompleted >= 1 },
    { key: 'level', emoji: '⭐', label: 'Reach Level 3', where: 'every trade, new sector and mission earns XP', done: input.level >= 3 },
    { key: 'turns', emoji: '⏳', label: 'Learn how turns work', done: input.turnsRead },
  ];
}

// ── #345: Captain's Log copy ───────────────────────────────────────────────

/** "~3 days" — the pace estimate, worded. `null` = no pace to project from. */
export function formatPace(days: number | null): string {
  if (days === null || !Number.isFinite(days)) return '—';
  if (days <= 0) return 'unlocked';
  if (days < 1) return 'under a day';
  if (days < 14) {
    const n = Math.round(days);
    return `~${n} day${n === 1 ? '' : 's'}`;
  }
  return `~${Math.round(days / 7)} weeks`;
}

export function paceSourceLabel(pace: { source: 'recent' | 'reference'; daysMeasured: number }): string {
  return pace.source === 'recent'
    ? `at your pace (last ${pace.daysMeasured} day${pace.daysMeasured === 1 ? '' : 's'})`
    : 'at a typical pace';
}

// ── #427: the guided first trade run ───────────────────────────────────────

/** The wire shape, by type only — the one copy lives in @bbs/contracts. */
export type RouteHint = NonNullable<TradeRouteHintOutput>;
type RouteStop = RouteHint['sell'];

export interface RouteHintView {
  /** One line per leg: what to do and where. */
  lines: string[];
  profitLine: string;
  /** What to do right now. */
  action: { kind: 'trade'; label: string } | { kind: 'jump'; label: string; sector: number };
}

const cr = (n: number) => `${Math.round(n).toLocaleString()} cr`;
const titleCase = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const jumps = (n: number) => `${n} jump${n === 1 ? '' : 's'}`;
const place = (stop: RouteStop, hops: number) => (hops === 0 ? `${stop.name} (here)` : `${stop.name}, sector ${stop.sectorNumber} (${jumps(hops)})`);

/** Word a server route hint into the card's lines and its one next step. */
export function describeRouteHint(hint: RouteHint): RouteHintView {
  const goods = titleCase(hint.commodity);
  if (hint.kind === 'sell') {
    return {
      lines: [`Sell your ${hint.units} ${goods} at ${place(hint.sell, hint.path.length)} for ~${cr(hint.sell.unitPrice)} each.`],
      profitLine: `Est. profit +${cr(hint.estProfit)} (you paid ~${cr(hint.avgCost)} each)`,
      action: hint.path.length === 0 ? { kind: 'trade', label: `Trade here: sell ${goods}` } : { kind: 'jump', label: `Jump to sector ${hint.path[0]}`, sector: hint.path[0]! },
    };
  }
  const lines = [
    `1. Buy ${hint.units} ${goods} at ${place(hint.buy, hint.pathToBuy.length)} for ~${cr(hint.buy.unitPrice)} each.`,
    `2. Sell at ${hint.sell.name}, sector ${hint.sell.sectorNumber} (${jumps(hint.pathToSell.length)} on) for ~${cr(hint.sell.unitPrice)}.`,
  ];
  return {
    lines,
    profitLine: `Est. profit +${cr(hint.estProfit)} on ${cr(hint.estCost)} spent`,
    action:
      hint.pathToBuy.length === 0
        ? { kind: 'trade', label: `Trade here: buy ${goods}` }
        : { kind: 'jump', label: `Jump to sector ${hint.pathToBuy[0]}`, sector: hint.pathToBuy[0]! },
  };
}
