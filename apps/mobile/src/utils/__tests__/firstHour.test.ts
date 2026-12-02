import { describe, expect, it } from 'vitest';
import { checklistSteps, describeRouteHint, formatPace, initialTab, paceSourceLabel, type RouteHint } from '../firstHour';

const TABS = ['comms', 'nav', 'ship', 'settings'] as const;

describe('#351 landing tab', () => {
  it('a first session (nothing stored) opens on Nav, not Comms', () => {
    expect(initialTab(null, TABS)).toBe('nav');
    expect(initialTab(undefined, TABS)).toBe('nav');
  });
  it('a returning captain keeps their last tab', () => {
    expect(initialTab('comms', TABS)).toBe('comms');
    expect(initialTab('ship', TABS)).toBe('ship');
  });
  it('a stale stored tab (e.g. the pre-v2.5 "feed") falls back to Nav', () => {
    expect(initialTab('feed', TABS)).toBe('nav');
  });
});

describe('#427 Getting Started', () => {
  const blank = { sectorsExplored: 0, tradesCompleted: 0, profitableSells: 0, missionsCompleted: 0, level: 1, turnsRead: false };
  it('every step can check off from a real counter', () => {
    const all = checklistSteps({ sectorsExplored: 1, tradesCompleted: 1, profitableSells: 1, missionsCompleted: 1, level: 3, turnsRead: true });
    expect(all.every((s) => s.done)).toBe(true);
    expect(checklistSteps(blank).some((s) => s.done)).toBe(false);
  });
  it('runs in the order a new captain can do it: fly, buy, sell, mission, L3', () => {
    expect(checklistSteps(blank).map((s) => s.key)).toEqual(['move', 'buy', 'sell', 'mission', 'level', 'turns']);
  });
  it('points missions at where they actually live', () => {
    expect(checklistSteps(blank).find((s) => s.key === 'mission')?.where).toBe('Ship → Missions');
  });
  it('a trade at a loss does not tick "sell it for a profit"', () => {
    const steps = checklistSteps({ ...blank, tradesCompleted: 2, profitableSells: 0 });
    expect(steps.find((s) => s.key === 'buy')?.done).toBe(true);
    expect(steps.find((s) => s.key === 'sell')?.done).toBe(false);
  });
});

describe('#345 pace copy', () => {
  it('words the estimate', () => {
    expect(formatPace(null)).toBe('—');
    expect(formatPace(0)).toBe('unlocked');
    expect(formatPace(0.4)).toBe('under a day');
    expect(formatPace(1.2)).toBe('~1 day');
    expect(formatPace(3.6)).toBe('~4 days');
    expect(formatPace(30)).toBe('~4 weeks');
  });
  it('says whose pace it is', () => {
    expect(paceSourceLabel({ source: 'reference', daysMeasured: 0 })).toBe('at a typical pace');
    expect(paceSourceLabel({ source: 'recent', daysMeasured: 3 })).toBe('at your pace (last 3 days)');
  });
});

describe('#427 guided trade run copy', () => {
  const stop = (name: string, sectorNumber: number, unitPrice: number) => ({ portId: name, name, archetype: 'standard', sectorNumber, unitPrice });
  it('buy here → the next step is the Port tab', () => {
    const hint: RouteHint = {
      kind: 'buy',
      commodity: 'organics',
      units: 20,
      buy: stop('Agri', 0, 75),
      sell: stop('Fed', 3, 153),
      pathToBuy: [],
      pathToSell: [1, 2, 3],
      estCost: 1_590,
      estProceeds: 2_877,
      estProfit: 1_287,
    };
    const view = describeRouteHint(hint);
    expect(view.lines[0]).toContain('Agri (here)');
    expect(view.lines[1]).toContain('sector 3 (3 jumps on)');
    expect(view.profitLine).toContain('+1,287 cr');
    expect(view.action).toEqual({ kind: 'trade', label: 'Trade here: buy Organics' });
  });
  it('buy elsewhere → the next step is the first jump', () => {
    const hint: RouteHint = {
      kind: 'buy',
      commodity: 'fuel',
      units: 20,
      buy: stop('Depot', 2, 90),
      sell: stop('Agri', 4, 144),
      pathToBuy: [1, 2],
      pathToSell: [3, 4],
      estCost: 1_900,
      estProceeds: 2_700,
      estProfit: 800,
    };
    expect(describeRouteHint(hint).action).toEqual({ kind: 'jump', label: 'Jump to sector 1', sector: 1 });
  });
  it('carrying cargo → where to sell it', () => {
    const hint: RouteHint = { kind: 'sell', commodity: 'equipment', units: 10, avgCost: 400, sell: stop('Agri', 5, 765), path: [5], estProceeds: 7_000, estProfit: 3_000 };
    const view = describeRouteHint(hint);
    expect(view.lines[0]).toContain('Sell your 10 Equipment');
    expect(view.action).toEqual({ kind: 'jump', label: 'Jump to sector 5', sector: 5 });
  });
});
