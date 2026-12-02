/**
 * Price memory (3.0 E11 leg 5, starnav-spec v1.0 §3.2 / §4 L3 / §9 Q4) —
 * PURE. `ChartSector.prices` is `{portId: {commodity: {buy, sell, at}}}`,
 * written at quote time for THIS captain (trade sheet, lot quote, the price
 * actually paid) and by the Merchant Exchange's Price Board refresh. The chart
 * never reads live port state for a sector you are not in (§8) — every price
 * drawn here is a memory with an age.
 *
 * Ages use the ONE band table in ./age (fresh < 1 h · today · this week ·
 * old); a price is a live fact, so it fades with its band.
 */
import type { ChartPriceMemory } from '@bbs/contracts/schemas';
import { LAUNCH_COMMODITIES } from '@bbs/domain';
import { ageBand, ageOpacity, formatAge, type AgeBand } from './age';

export interface PriceLine {
  portId: string;
  /** 1-based, in portId order — "Port 2" when a sector holds more than one. */
  portIndex: number;
  commodity: string;
  /** What the port SELLS to you at (null = the sheet hid Buy for that row). */
  buy: number | null;
  /** What the port PAYS you. */
  sell: number | null;
  at: string;
  band: AgeBand;
  opacity: number;
  /** "3 h ago" */
  age: string;
}

const COMMODITY_ORDER: ReadonlyArray<string> = LAUNCH_COMMODITIES;

function commodityRank(c: string): number {
  const i = COMMODITY_ORDER.indexOf(c);
  return i < 0 ? COMMODITY_ORDER.length : i;
}

/** Does this sector carry any remembered price? */
export function hasPrices(prices: ChartPriceMemory | null | undefined): prices is ChartPriceMemory {
  if (!prices) return false;
  for (const port of Object.values(prices)) if (Object.keys(port).length > 0) return true;
  return false;
}

/** Every remembered price, one line per port × commodity (ports in id order, commodities in catalog order). */
export function priceLines(prices: ChartPriceMemory | null | undefined, now: number): PriceLine[] {
  if (!hasPrices(prices)) return [];
  const out: PriceLine[] = [];
  const portIds = Object.keys(prices).sort();
  portIds.forEach((portId, i) => {
    const sheet = prices[portId] ?? {};
    const commodities = Object.keys(sheet).sort((a, b) => commodityRank(a) - commodityRank(b) || a.localeCompare(b));
    for (const commodity of commodities) {
      const p = sheet[commodity]!;
      out.push({
        portId,
        portIndex: i + 1,
        commodity,
        buy: p.buy,
        sell: p.sell,
        at: p.at,
        band: ageBand(p.at, now),
        opacity: ageOpacity(p.at, now),
        age: formatAge(p.at, now),
      });
    }
  });
  return out;
}

/** The newest `at` across every port and commodity (null when nothing is remembered). */
export function latestPriceAt(prices: ChartPriceMemory | null | undefined): string | null {
  if (!prices) return null;
  let best: string | null = null;
  let bestT = -Infinity;
  for (const sheet of Object.values(prices)) {
    for (const p of Object.values(sheet)) {
      const t = Date.parse(p.at);
      if (!Number.isNaN(t) && t > bestT) {
        bestT = t;
        best = p.at;
      }
    }
  }
  return best;
}

/** The canvas badge at the detail zoom: one mark per priced sector, faded by its newest price. */
export function priceBadge(prices: ChartPriceMemory | null | undefined, now: number): { text: string; opacity: number } | null {
  const at = latestPriceAt(prices);
  if (!at) return null;
  return { text: '$', opacity: ageOpacity(at, now) };
}

/** "buy 24 · sell 19" — a hidden side reads "—". */
export function priceText(line: Pick<PriceLine, 'buy' | 'sell'>): string {
  const f = (n: number | null) => (n == null ? '—' : n.toLocaleString());
  return `buy ${f(line.buy)} · sell ${f(line.sell)}`;
}

/**
 * The heading over one port's price rows: the port's name when the server
 * sent `portNames` (PR #575), else "Port N" when the sector remembers more
 * than one port, else null (one unnamed port needs no heading).
 */
export function portHeading(
  line: Pick<PriceLine, 'portId' | 'portIndex'>,
  portNames: Readonly<Record<string, string>> | null | undefined,
  portCount: number,
): string | null {
  const name = portNames?.[line.portId];
  if (name) return name;
  return portCount > 1 ? `Port ${line.portIndex}` : null;
}
