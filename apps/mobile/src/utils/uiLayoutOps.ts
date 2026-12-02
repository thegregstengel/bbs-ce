/**
 * uiLayoutOps — the PURE edits a player can make to the panel layout
 * (3.0 E8, #514). Every function takes a layout and returns a NEW, normalized
 * layout; nothing here touches React, storage or the network, so the
 * node-env tests in `__tests__/uiLayoutOps.test.ts` cover the whole surface.
 *
 * The record shape, the registry and the normalizer are THE one copy in
 * `@bbs/contracts/ui-layout` (E7, #513). This module only composes them:
 *
 *   - a key names exactly one tab (the registry says which), so every op
 *     takes a key, not a (tab, key) pair — the two can't disagree;
 *   - `normalizeUiLayout` runs on every result, so pinned panels snap back to
 *     their slots, non-hideable keys never land in `hidden`, and a field equal
 *     to its default disappears — "reset" is just the empty record (#514).
 *
 * `@bbs/contracts/ui-layout` is the trpc-free subpath (same rule as
 * `@bbs/contracts/schemas`): the barrel builds tRPC at module scope and is
 * banned from the bundle by services/__tests__/noServerImports.test.ts.
 */
import {
  UI_TABS,
  emptyUiLayout,
  normalizeUiLayout,
  panelEntry,
  panelsForTab,
  resolveTabLayout,
  type PanelKey,
  type UiLayout,
  type UiTab,
  type UiTabLayout,
} from '@bbs/contracts/ui-layout';

export type MoveDirection = -1 | 1;

export interface MoveOptions {
  /**
   * Swap with the nearest VISIBLE neighbour (the in-place sheet, where a
   * hidden panel in between would make "Move up" look like a no-op). The
   * editor lists hidden rows too, so it moves one row at a time.
   */
  visibleOnly?: boolean;
}

/** The tab a key belongs to, or null for a key the registry doesn't know. */
export function tabOfKey(key: string): UiTab | null {
  return panelEntry(key)?.tab ?? null;
}

/** A tab's FULL current order — hidden panels included (hidden is a filter). */
export function tabOrder(layout: UiLayout, tab: UiTab): PanelKey[] {
  const normalized = normalizeUiLayout(layout);
  return (normalized.tabs[tab]?.order ?? panelsForTab(tab).map((p) => p.key)) as PanelKey[];
}

/** The hidden set for a tab, as the registry-ordered list the record stores. */
export function tabHidden(layout: UiLayout, tab: UiTab): PanelKey[] {
  return (normalizeUiLayout(layout).tabs[tab]?.hidden ?? []) as PanelKey[];
}

export function isHidden(layout: UiLayout, key: PanelKey): boolean {
  const tab = tabOfKey(key);
  return tab ? tabHidden(layout, tab).includes(key) : false;
}

/** Whether a key currently starts folded (its `collapsed` membership). */
export function isCollapsedDefault(layout: UiLayout, key: PanelKey): boolean {
  const tab = tabOfKey(key);
  return tab ? resolveTabLayout(layout, tab).collapsed.has(key) : false;
}

function withTab(layout: UiLayout, tab: UiTab, patch: (current: UiTabLayout) => UiTabLayout): UiLayout {
  const normalized = normalizeUiLayout(layout);
  const current = normalized.tabs[tab] ?? {};
  return normalizeUiLayout({ v: normalized.v, tabs: { ...normalized.tabs, [tab]: patch(current) } });
}

/** Switch a panel off. Non-hideable keys are a no-op (the normalizer drops them). */
export function hidePanel(layout: UiLayout, key: PanelKey): UiLayout {
  const tab = tabOfKey(key);
  if (!tab) return normalizeUiLayout(layout);
  return withTab(layout, tab, (t) => ({ ...t, hidden: [...(t.hidden ?? []), key] }));
}

/** Switch a panel back on. */
export function showPanel(layout: UiLayout, key: PanelKey): UiLayout {
  const tab = tabOfKey(key);
  if (!tab) return normalizeUiLayout(layout);
  return withTab(layout, tab, (t) => ({ ...t, hidden: (t.hidden ?? []).filter((k) => k !== key) }));
}

/**
 * The index this key would swap with for a move, or -1 when it can't move:
 * the key is pinned, it is already at the edge, or every candidate in that
 * direction is pinned (pinned slots are never swapped through).
 */
export function moveTarget(layout: UiLayout, key: PanelKey, direction: MoveDirection, opts: MoveOptions = {}): number {
  const tab = tabOfKey(key);
  const entry = panelEntry(key);
  if (!tab || !entry || entry.pinned) return -1;
  const order = tabOrder(layout, tab);
  const hidden = new Set(tabHidden(layout, tab));
  const from = order.indexOf(key);
  if (from < 0) return -1;
  for (let i = from + direction; i >= 0 && i < order.length; i += direction) {
    const candidate = panelEntry(order[i]!);
    if (!candidate || candidate.pinned) continue;
    if (opts.visibleOnly && hidden.has(order[i]!)) continue;
    return i;
  }
  return -1;
}

export function canMove(layout: UiLayout, key: PanelKey, direction: MoveDirection, opts: MoveOptions = {}): boolean {
  return moveTarget(layout, key, direction, opts) >= 0;
}

/** Move a panel one step up (-1) or down (+1). Returns the same layout when it can't move. */
export function movePanel(layout: UiLayout, key: PanelKey, direction: MoveDirection, opts: MoveOptions = {}): UiLayout {
  const tab = tabOfKey(key);
  const to = moveTarget(layout, key, direction, opts);
  if (!tab || to < 0) return normalizeUiLayout(layout);
  const order = tabOrder(layout, tab);
  const from = order.indexOf(key);
  const next = [...order];
  next[from] = order[to]!;
  next[to] = key;
  return withTab(layout, tab, (t) => ({ ...t, order: next }));
}

/**
 * Set whether a panel starts folded. `collapsed` is the COMPLETE set for the
 * tab when present, so the patch is built from the resolved set (defaults
 * applied), not from the raw field. Non-collapsible keys are a no-op.
 */
export function setCollapsedDefault(layout: UiLayout, key: PanelKey, collapsed: boolean): UiLayout {
  const tab = tabOfKey(key);
  const entry = panelEntry(key);
  if (!tab || !entry || !entry.collapsible) return normalizeUiLayout(layout);
  const current = new Set(resolveTabLayout(layout, tab).collapsed);
  if (collapsed) current.add(key);
  else current.delete(key);
  return withTab(layout, tab, (t) => ({ ...t, collapsed: [...current] }));
}

/** One tab back to its defaults — the record simply loses that tab's key. */
export function resetTab(layout: UiLayout, tab: UiTab): UiLayout {
  const normalized = normalizeUiLayout(layout);
  const tabs = { ...normalized.tabs };
  delete tabs[tab];
  return normalizeUiLayout({ v: normalized.v, tabs });
}

/** Everything back to defaults — THE empty record (no second code path). */
export function resetAll(): UiLayout {
  return emptyUiLayout();
}

/** True when the tab carries any customization at all. */
export function isTabCustomized(layout: UiLayout, tab: UiTab): boolean {
  return normalizeUiLayout(layout).tabs[tab] !== undefined;
}

/**
 * Every collapsible registry key → whether it starts folded, across all
 * tabs. This is what the collapse store is loaded with (E7 sink), so a
 * `Collapsible` keyed by a registry key reads the record, not its own
 * `defaultCollapsed` prop.
 */
export function collapsedMapFor(layout: UiLayout): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const tab of UI_TABS) {
    const resolved = resolveTabLayout(layout, tab);
    for (const panel of panelsForTab(tab)) {
      if (panel.collapsible) out[panel.key] = resolved.collapsed.has(panel.key);
    }
  }
  return out;
}

/** "11 panels · 2 hidden · custom order" — the editor's tab-row detail. */
export function describeTab(layout: UiLayout, tab: UiTab): string {
  const panels = panelsForTab(tab);
  const hidden = tabHidden(layout, tab).length;
  const normalized = normalizeUiLayout(layout).tabs[tab];
  const parts = [`${panels.length} panel${panels.length === 1 ? '' : 's'}`];
  if (hidden > 0) parts.push(`${hidden} hidden`);
  if (normalized?.order) parts.push('custom order');
  if (normalized?.collapsed) parts.push('custom folds');
  return parts.join(' · ');
}
