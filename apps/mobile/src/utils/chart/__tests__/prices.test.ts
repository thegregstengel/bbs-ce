/**
 * E11 legs 5 + 6 client (starnav-spec v1.0 §4 L3, §9 Q1/Q4): price memory
 * lines + badge (pure), the Shipyard's per-level layer names, and the
 * "where intel is sold" rule the Buy-the-visit slot keys on.
 */
import { describe, expect, it } from 'vitest';
import { CHART_LAYER_TITLES } from '@bbs/contracts/schemas';
import { hasPrices, latestPriceAt, priceBadge, priceLines, priceText } from '../prices';
import { layersAddedAt, starNavLevelLine } from '../layers';
import { AGE_OPACITY } from '../age';
import { sellsIntel } from '../../../../services/portDirectory';

const NOW = Date.parse('2026-10-20T12:00:00Z');
const H = 3600_000;
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

describe('price memory (L3)', () => {
  const prices = {
    'port-b': { equipment: { buy: 40, sell: 31, at: iso(30 * 60_000) } },
    'port-a': {
      organics: { buy: null, sell: 12, at: iso(3 * H) },
      fuel: { buy: 22, sell: 18, at: iso(2 * 24 * H) },
    },
  };

  it('one line per port × commodity — ports by id, commodities in catalog order, each aged', () => {
    const lines = priceLines(prices, NOW);
    expect(lines.map((l) => `${l.portIndex}:${l.commodity}`)).toEqual(['1:fuel', '1:organics', '2:equipment']);
    expect(lines[0]).toMatchObject({ portId: 'port-a', band: 'week', opacity: AGE_OPACITY.week, age: '2 d ago' });
    expect(lines[1]).toMatchObject({ buy: null, sell: 12, band: 'today' });
    expect(lines[2]).toMatchObject({ band: 'fresh', opacity: 1, age: '30 min ago' });
  });

  it('a hidden side reads as a dash', () => {
    expect(priceText({ buy: null, sell: 1200 })).toBe(`buy — · sell ${(1200).toLocaleString()}`);
  });

  it('the badge fades by the NEWEST price; nothing remembered = no badge', () => {
    expect(latestPriceAt(prices)).toBe(iso(30 * 60_000));
    expect(priceBadge(prices, NOW)).toEqual({ text: '$', opacity: 1 });
    expect(priceBadge(null, NOW)).toBeNull();
    expect(priceBadge({ 'port-a': {} }, NOW)).toBeNull();
    expect(hasPrices({ 'port-a': {} })).toBe(false);
    expect(priceLines(undefined, NOW)).toEqual([]);
  });
});

describe('Shipyard Drives — StarNav levels by the layer they unlock (§4)', () => {
  it('reads "L{n} · title" off CHART_LAYER_TITLES', () => {
    expect(starNavLevelLine(1)).toBe(`L1 · ${CHART_LAYER_TITLES.sweep}`);
    expect(starNavLevelLine(2)).toBe(`L2 · ${CHART_LAYER_TITLES.hazards}`);
    expect(starNavLevelLine(3)).toBe(`L3 · ${CHART_LAYER_TITLES.ports}`);
    expect(starNavLevelLine(4)).toBe(`L4 · ${CHART_LAYER_TITLES.contacts}`);
    expect(starNavLevelLine(5)).toBe(`L5 · ${CHART_LAYER_TITLES.traffic}`);
    expect(layersAddedAt(0)).toEqual(['chart', 'trail']);
    expect(starNavLevelLine(9)).toBe('L9');
  });
});

describe('Buy the visit — where intel is sold', () => {
  it('a port whose catalog services include the tavern or the research lab', () => {
    expect(sellsIntel(['trading', 'tavern'])).toBe(true);
    expect(sellsIntel(['research'])).toBe(true);
    expect(sellsIntel(['trading', 'banking'])).toBe(false);
    expect(sellsIntel(undefined)).toBe(false);
  });
});
