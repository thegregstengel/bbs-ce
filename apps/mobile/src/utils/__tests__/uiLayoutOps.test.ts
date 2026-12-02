/**
 * uiLayoutOps (3.0 E8, #514) — the pure layout edits, against the real
 * registry in @bbs/contracts. Node env, no RN imports.
 */
import { describe, expect, it } from 'vitest';
import { emptyUiLayout, normalizeUiLayout, panelsForTab, resolveTabLayout, type PanelKey } from '@bbs/contracts/ui-layout';
import {
  canMove,
  collapsedMapFor,
  describeTab,
  hidePanel,
  isCollapsedDefault,
  isHidden,
  isTabCustomized,
  movePanel,
  moveTarget,
  resetAll,
  resetTab,
  setCollapsedDefault,
  showPanel,
  tabOfKey,
  tabOrder,
} from '../uiLayoutOps';

const EMPTY = emptyUiLayout();
const navDefaults = panelsForTab('nav').map((p) => p.key);

describe('uiLayoutOps — hide / show', () => {
  it('hides a hideable panel and the record stays canonical', () => {
    const next = hidePanel(EMPTY, 'nav.beacons');
    expect(next).toEqual({ v: 1, tabs: { nav: { hidden: ['nav.beacons'] } } });
    expect(isHidden(next, 'nav.beacons')).toBe(true);
    expect(resolveTabLayout(next, 'nav').visible).not.toContain('nav.beacons');
    // hidden is a filter — the full order still carries the key
    expect(tabOrder(next, 'nav')).toEqual(navDefaults);
  });

  it('refuses to hide pinned and locked panels (normalizer drops them)', () => {
    expect(hidePanel(EMPTY, 'nav.sector')).toEqual(EMPTY); // pinned
    expect(hidePanel(EMPTY, 'nav.warp')).toEqual(EMPTY); // locked
    expect(hidePanel(EMPTY, 'settings.account')).toEqual(EMPTY); // pinned (compliance)
  });

  it('show reverses hide back to the empty record', () => {
    const hidden = hidePanel(hidePanel(EMPTY, 'nav.beacons'), 'nav.captainsLog');
    expect(hidden.tabs.nav?.hidden).toEqual(['nav.beacons', 'nav.captainsLog']);
    expect(showPanel(showPanel(hidden, 'nav.beacons'), 'nav.captainsLog')).toEqual(EMPTY);
  });

  it('ignores keys the registry does not know', () => {
    expect(hidePanel(EMPTY, 'nope.nothing' as PanelKey)).toEqual(EMPTY);
    expect(tabOfKey('nope.nothing')).toBeNull();
    expect(tabOfKey('ship.hold')).toBe('ship');
  });
});

describe('uiLayoutOps — move', () => {
  it('swaps with the neighbour in that direction', () => {
    // nav defaults: whatNow, firstTrade, onboarding, sector(P), contacts(P), starnav(L), move(P), warp, wormholes, beacons, captainsLog
    // (nav.recent retired in E11 leg 4 — the chart's Trail layer covers it)
    const next = movePanel(EMPTY, 'nav.beacons', -1);
    const order = tabOrder(next, 'nav');
    expect(order.indexOf('nav.beacons')).toBe(8);
    expect(order.indexOf('nav.wormholes')).toBe(9);
    expect(next.tabs.nav?.order).toEqual(order);
  });

  it('never moves a pinned panel and never swaps through a pinned slot', () => {
    expect(movePanel(EMPTY, 'nav.sector', 1)).toEqual(EMPTY);
    expect(canMove(EMPTY, 'nav.sector', -1)).toBe(false);
    // onboarding (index 2) moving down skips sector (pinned 3) and swaps with contacts (now hideable/movable)
    const next = movePanel(EMPTY, 'nav.onboarding', 1);
    const order = tabOrder(next, 'nav');
    expect(order[2]).toBe('nav.contacts');
    expect(order[3]).toBe('nav.sector');
    expect(order[4]).toBe('nav.onboarding');
  });

  it('is a no-op at the edge', () => {
    expect(movePanel(EMPTY, 'nav.whatNow', -1)).toEqual(EMPTY);
    expect(movePanel(EMPTY, 'nav.captainsLog', 1)).toEqual(EMPTY);
    expect(moveTarget(EMPTY, 'nav.captainsLog', 1)).toBe(-1);
  });

  it('visibleOnly skips hidden neighbours (the in-place sheet)', () => {
    const hidden = hidePanel(EMPTY, 'nav.beacons');
    // captainsLog up: the editor swaps with beacons (hidden) …
    expect(tabOrder(movePanel(hidden, 'nav.captainsLog', -1), 'nav').indexOf('nav.captainsLog')).toBe(9);
    // … the sheet skips it and swaps with wormholes
    const sheet = movePanel(hidden, 'nav.captainsLog', -1, { visibleOnly: true });
    expect(tabOrder(sheet, 'nav').indexOf('nav.captainsLog')).toBe(8);
    expect(resolveTabLayout(sheet, 'nav').visible.indexOf('nav.captainsLog')).toBeLessThan(resolveTabLayout(sheet, 'nav').visible.indexOf('nav.wormholes'));
  });

  it('moving back restores the empty record', () => {
    const moved = movePanel(EMPTY, 'ship.hold', -1);
    expect(moved.tabs.ship?.order).toBeDefined();
    expect(movePanel(moved, 'ship.hold', 1)).toEqual(EMPTY);
  });
});

describe('uiLayoutOps — collapsed by default', () => {
  it('folds a collapsible panel and unfolds a registry-folded one', () => {
    const folded = setCollapsedDefault(EMPTY, 'ship.hold', true);
    expect(isCollapsedDefault(folded, 'ship.hold')).toBe(true);
    // the record holds the COMPLETE set for the tab: registry default (log) + hold
    expect(folded.tabs.ship?.collapsed).toEqual(['ship.hold', 'ship.log']);

    const unfolded = setCollapsedDefault(EMPTY, 'ship.log', false);
    expect(unfolded.tabs.ship?.collapsed).toEqual([]);
    expect(isCollapsedDefault(unfolded, 'ship.log')).toBe(false);
  });

  it('is a no-op for non-collapsible keys and for the default value', () => {
    expect(setCollapsedDefault(EMPTY, 'nav.sector', true)).toEqual(EMPTY);
    expect(setCollapsedDefault(EMPTY, 'ship.log', true)).toEqual(EMPTY);
    expect(setCollapsedDefault(EMPTY, 'nav.beacons', false)).toEqual(EMPTY);
  });

  it('collapsedMapFor covers every collapsible key and follows the record', () => {
    const map = collapsedMapFor(EMPTY);
    expect(map['ship.log']).toBe(true);
    expect(map['nav.beacons']).toBe(false);
    expect(map['nav.sector']).toBeUndefined(); // not collapsible
    expect(collapsedMapFor(setCollapsedDefault(EMPTY, 'nav.beacons', true))['nav.beacons']).toBe(true);
  });
});

describe('uiLayoutOps — reset', () => {
  const messy = normalizeUiLayout({
    v: 1,
    tabs: {
      nav: { hidden: ['nav.beacons'], order: [...navDefaults].reverse() },
      ship: { hidden: ['ship.log'] },
    },
  });

  it('resetTab drops that tab only', () => {
    const next = resetTab(messy, 'nav');
    expect(next.tabs.nav).toBeUndefined();
    expect(next.tabs.ship).toEqual({ hidden: ['ship.log'] });
    expect(isTabCustomized(next, 'nav')).toBe(false);
    expect(isTabCustomized(next, 'ship')).toBe(true);
  });

  it('resetAll is the empty record', () => {
    expect(resetAll()).toEqual({ v: 1, tabs: {} });
  });

  it('a corrupt record renders defaults (safety net)', () => {
    const corrupt = { v: 7, tabs: 'nope' } as unknown as ReturnType<typeof emptyUiLayout>;
    expect(tabOrder(corrupt, 'nav')).toEqual(navDefaults);
    expect(hidePanel(corrupt, 'nav.beacons')).toEqual({ v: 1, tabs: { nav: { hidden: ['nav.beacons'] } } });
  });

  it('describeTab names what changed', () => {
    expect(describeTab(EMPTY, 'nav')).toBe('11 panels');
    expect(describeTab(messy, 'nav')).toBe('11 panels · 1 hidden · custom order');
    expect(describeTab(setCollapsedDefault(EMPTY, 'ship.hold', true), 'ship')).toBe('6 panels · custom folds');
  });
});
