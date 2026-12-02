/**
 * The first hour (#345 / #427) — pure helpers behind the Captain's Log
 * (next-unlocks card) and the guided first trade run.
 *
 * Measured on prod (#335): 8 of 19 seated captains never passed level 3 and
 * never came back after day one. Two of the things they could not see:
 *  - what levelling up is FOR (the first gate sits at L5; nothing said so), and
 *  - where to make money (a port quotes its own prices, never a route).
 *
 * Everything here reads the season's own config — the gate table comes from
 * the galaxy's `progression` row and prices from the live quote path. No
 * client ever holds a copy of either (one copy of every constant).
 */
import { bfsBall, type Adjacency } from "./npc-lifecycle.js";
import { blendAvgCost, computeBuyTotals, computeSellTotals } from "./market-catalog.js";
import { lotUnitPrice, type MarketTuning, type TradeSide } from "./market.js";
import { levelForXp, xpForLevel, type LevelGate, type ProgressionConfig } from "./progression.js";

// ---------------------------------------------------------------------------
// 1. Captain's Log — the gate ladder against the player's XP and pace
// ---------------------------------------------------------------------------

export interface GateDescription {
  /** Short name — what the card's row says. */
  title: string;
  /** One line: what it lets you do. */
  detail: string;
}

/**
 * Display copy for the progression gate table, keyed `contentKind:contentKey`.
 * Copy only: the LEVELS live in the season's `progression` config. A gate a
 * season adds without copy here still renders, via {@link describeGate}'s
 * fallback.
 */
export const LEVEL_GATE_DESCRIPTIONS: Readonly<Record<string, GateDescription>> = {
  "ship_tier:2": { title: "Tier 2 hulls", detail: "Bigger holds and better shields at the shipyard." },
  "ship_tier:3": { title: "Tier 3 hulls", detail: "Line ships — faction hulls and serious cargo." },
  "ship_tier:4": { title: "Tier 4 hulls", detail: "Heavy hulls built for war or bulk freight." },
  "ship_tier:5": { title: "Tier 5 hulls", detail: "Capital ships — every line's flagship." },
  "ship_tier:6": { title: "Tier 6 hulls", detail: "Super-capital hulls — enormous holds and firepower." },
  "upgrade:tesseract": { title: "Tesseract drive", detail: "Jump to any charted sector in one move." },
  "structure:factory": { title: "Planet factory", detail: "Boost a colony's production." },
  "structure:shield": { title: "Planet shield", detail: "Harden a colony against raids." },
  "structure:barracks": { title: "Planet barracks", detail: "Turn colonists into a garrison." },
  "structure:citadel": { title: "Planet citadel", detail: "The capstone colony structure." },
  "action:bounty_post": { title: "Post bounties", detail: "Put a price on another captain's head." },
  "action:blackmarket_buy": { title: "Black market", detail: "Buy contraband and rare consumables." },
  "action:corp_create": { title: "Found a corporation", detail: "Start your own crew, bank and chat." },
  "action:contraband_sell": { title: "Smuggling", detail: "Sell contraband for premium profits." },
  "action:planet_claim": { title: "Claim planets", detail: "Settle a world and build an economy." },
  "action:fleet_join": { title: "Join fleets", detail: "Fly with other captains in a strike group." },
  "action:port_siege": { title: "Siege ports", detail: "Capture ports and tax every trade there." },
  "action:fleet_lead": { title: "Lead fleets", detail: "Form and command your own strike group." },
  "action:starbase_build": { title: "Build a starbase", detail: "Turn a planet into your own respawn point." },
  // Next-season gates (#385, season-ruleset.ts NEXT_SEASON_GATES).
  "action:chat_post": { title: "Galaxy chat", detail: "Post to the galaxy channel and start hails." },
  "action:planet_lay_mines": { title: "Planetary minelaying", detail: "Turn a colony's garrison into sector mines." },
  "tech_module:cargo_compressors": { title: "Cargo Compressors", detail: "Tech hub: +20% cargo capacity." },
  "tech_module:shield_booster": { title: "Shield Booster", detail: "Tech hub: +15% max shields." },
  "tech_module:attack_systems": { title: "Attack Systems", detail: "Tech hub: +10% attack power in combat." },
  "tech_module:armor_plating": { title: "Armor Plating", detail: "Tech hub: +10% defense power in combat." },
  "tech_module:combat_ai": { title: "Combat AI", detail: "Tech hub: +20% fighter effectiveness." },
  "tech_module:warp_optimizer": { title: "Warp Optimizer", detail: "Tech hub: warp jumps cost 1 fewer turn." },
  "tech_module:advanced_sensors": { title: "Advanced Sensors", detail: "Tech hub: spot stealth attackers first." },
  "tech_module:stealth_plating": { title: "Stealth Plating", detail: "Tech hub: slip past patrol contraband scans." },
  "tech_module:patrol_transponder": { title: "Patrol Transponder", detail: "Tech hub (Federation): patrols wave you through." },
  "tech_module:false_manifest": { title: "False Manifest", detail: "Tech hub (Syndicate): reroll one failed scan a day." },
  "mercenary:escort_wing": { title: "Escort retinue", detail: "Hire a wing that fights beside you against NPCs." },
  "mercenary:veteran_wing": { title: "Veteran retinue", detail: "A stronger hired wing for PvE fights." },
  "mercenary:elite_wing": { title: "Elite retinue", detail: "The best mercenaries money can hire." },
};

/** Copy for one gate — never throws, never blank. */
export function describeGate(gate: Pick<LevelGate, "contentKind" | "contentKey">): GateDescription {
  const known = LEVEL_GATE_DESCRIPTIONS[`${gate.contentKind}:${gate.contentKey}`];
  if (known) return known;
  const words = gate.contentKey.replace(/[_-]+/g, " ").trim();
  return { title: words.charAt(0).toUpperCase() + words.slice(1), detail: `Unlocks ${gate.contentKind.replace(/_/g, " ")}.` };
}

export interface UnlockStep {
  contentKind: string;
  contentKey: string;
  minLevel: number;
  title: string;
  detail: string;
  /** Total XP the gate needs on THIS season's curve. */
  xpRequired: number;
  /** XP still to earn (0 once unlocked). */
  xpToGo: number;
  unlocked: boolean;
  /** Days to clear it at `xpPerDay` (0 once unlocked; null if the pace is 0). */
  daysAtPace: number | null;
}

/** The whole gate ladder against a player's XP, lowest level first (ties keep table order). */
export function unlockLadder(config: ProgressionConfig, xp: number, xpPerDay: number): UnlockStep[] {
  const level = levelForXp(xp, config.curve);
  return config.gates
    .map((gate, index) => ({ gate, index }))
    .sort((a, b) => a.gate.minLevel - b.gate.minLevel || a.index - b.index)
    .map(({ gate }) => {
      const xpRequired = xpForLevel(gate.minLevel, config.curve);
      const unlocked = level >= gate.minLevel;
      const xpToGo = unlocked ? 0 : Math.max(0, xpRequired - xp);
      return {
        contentKind: gate.contentKind,
        contentKey: gate.contentKey,
        minLevel: gate.minLevel,
        ...describeGate(gate),
        xpRequired,
        xpToGo,
        unlocked,
        daysAtPace: unlocked ? 0 : xpPerDay > 0 ? xpToGo / xpPerDay : null,
      };
    });
}

/** How many full days the pace looks back over. */
export const PACE_WINDOW_DAYS = 7;

export interface XpPace {
  xpPerDay: number;
  /** `recent` = the player's own xp_daily; `reference` = the season's tuning rate. */
  source: "recent" | "reference";
  /** Full UTC days the recent figure averages over (0 when `reference`). */
  daysMeasured: number;
}

/**
 * The player's XP/day, from their `xp_daily` rows.
 *
 * Only FULL UTC days count — today is still in progress, and dividing a
 * twenty-minute session by a whole day would tell a brand-new captain that
 * L5 is months away. Days before the join day don't count either (they
 * weren't playing). With no full day yet — or no XP in the window at all —
 * the season's `referenceXpPerDay` stands in, and `source` says so.
 */
export function xpPaceFromHistory(input: {
  daily: Array<{ day: string; gained: number }>;
  joinedAt: Date;
  now: Date;
  referenceXpPerDay: number;
  windowDays?: number;
}): XpPace {
  const windowDays = input.windowDays ?? PACE_WINDOW_DAYS;
  const dayMs = 86_400_000;
  const today = Date.UTC(input.now.getUTCFullYear(), input.now.getUTCMonth(), input.now.getUTCDate());
  const joinDay = Date.UTC(input.joinedAt.getUTCFullYear(), input.joinedAt.getUTCMonth(), input.joinedAt.getUTCDate());
  const start = Math.max(joinDay, today - windowDays * dayMs);
  const daysMeasured = Math.max(0, Math.round((today - start) / dayMs));
  let gained = 0;
  for (const row of input.daily) {
    const t = Date.parse(`${row.day}T00:00:00Z`);
    if (t >= start && t < today) gained += Math.max(0, row.gained);
  }
  if (daysMeasured === 0 || gained <= 0) {
    return { xpPerDay: Math.max(0, input.referenceXpPerDay), source: "reference", daysMeasured: 0 };
  }
  return { xpPerDay: gained / daysMeasured, source: "recent", daysMeasured };
}

// ---------------------------------------------------------------------------
// 2. The guided first trade run — "buy here, sell there, here's your profit"
// ---------------------------------------------------------------------------

export interface RouteQuote {
  commodity: string;
  /** The port SELLS this commodity to players (catalog `sells`). */
  sells: boolean;
  stock: number;
  /** Per-unit price the player pays here (already through the modifier bands). */
  buyPrice: number;
  /** Per-unit price the player receives here. */
  sellPrice: number;
  /**
   * #490: the market row behind the quote. When present, the planner prices
   * each proposed lot through `lotUnitPrice` — the call the trade charges by
   * — instead of the per-unit sheet price, so "the real trades land on the
   * promised profit" holds for big lots too.
   */
  lot?: {
    row: { anchorBuy: number; stock: number; baselineStock: number; maxStock: number; pressure: number };
    pressureEligible: boolean;
    modifiers: { buy: number; sell: number };
    tuning: MarketTuning;
  };
}

/** The unit price a lot of `units` would actually trade at (sheet price without a `lot`). */
function quoteUnitPrice(q: RouteQuote, side: TradeSide, units: number): number {
  if (!q.lot) return side === "buy" ? q.buyPrice : q.sellPrice;
  return lotUnitPrice(q.lot.row, side, units, q.lot.pressureEligible, q.lot.modifiers, q.lot.tuning).unitPrice;
}

export interface RoutePort {
  portId: string;
  name: string;
  archetype: string;
  sectorNumber: number;
  taxRate: number;
  feePct: number;
  quotes: RouteQuote[];
}

export interface RouteCargoLot {
  commodity: string;
  units: number;
  avgCost: number;
}

export interface RouteStop {
  portId: string;
  name: string;
  archetype: string;
  sectorNumber: number;
  unitPrice: number;
}

export type TradeRouteHint =
  | {
      kind: "sell";
      commodity: string;
      units: number;
      avgCost: number;
      sell: RouteStop;
      /** Sectors to fly through to reach the sell port (excludes the start; empty = here). */
      path: number[];
      estProceeds: number;
      estProfit: number;
    }
  | {
      kind: "buy";
      commodity: string;
      units: number;
      buy: RouteStop;
      sell: RouteStop;
      /** Start → buy port (excludes the start; empty = buy right here). */
      pathToBuy: number[];
      /** Buy port → sell port (excludes the buy sector). */
      pathToSell: number[];
      estCost: number;
      estProceeds: number;
      estProfit: number;
    };

/**
 * #502: the guided trade run is for a captain who has not yet sold anything
 * over its cost basis — THE one predicate. The server answers `trade.routeHint`
 * only while this holds; the mobile First Trade Run card words its copy off it.
 */
export function firstTradeRunPending(stats: { profitableSells?: number | null } | null | undefined): boolean {
  return Number(stats?.profitableSells ?? 0) <= 0;
}

/** How far the hint looks — a first run should stay a first run. */
export const ROUTE_HINT_MAX_HOPS = 4;
const ROUTE_HINT_MAX_NODES = 400;

/** Shortest path from → to over `adjacency`, excluding `from` ([] when equal; null if unreachable). */
export function bfsPath(adjacency: Adjacency, from: number, to: number, maxNodes = ROUTE_HINT_MAX_NODES): number[] | null {
  if (from === to) return [];
  const parent = new Map<number, number>([[from, from]]);
  const queue = [from];
  while (queue.length > 0 && parent.size < maxNodes) {
    const current = queue.shift()!;
    for (const next of adjacency.get(current) ?? []) {
      if (parent.has(next)) continue;
      parent.set(next, current);
      if (next === to) {
        const path = [to];
        let hop = to;
        while (parent.get(hop) !== from) {
          hop = parent.get(hop)!;
          path.unshift(hop);
        }
        return path;
      }
      queue.push(next);
    }
  }
  return null;
}

/**
 * Turns a route hint costs, as the planner scores it: one per jump plus one
 * per trade leg. THE one copy — the planner's score and the hull projection
 * (#353) both divide by it.
 */
export function routeTurns(hint: TradeRouteHint): number {
  return hint.kind === "sell" ? hint.path.length + 1 : hint.pathToBuy.length + hint.pathToSell.length + 2;
}

/** Estimated profit per turn of a route hint (the planner's score). */
export function routeProfitPerTurn(hint: TradeRouteHint): number {
  return hint.estProfit / routeTurns(hint);
}

function stop(port: RoutePort, unitPrice: number): RouteStop {
  return { portId: port.portId, name: port.name, archetype: port.archetype, sectorNumber: port.sectorNumber, unitPrice };
}

/**
 * Pick the one trade run worth suggesting to a new captain.
 *
 * - Carrying (non-contraband) cargo: the best place to SELL it within reach,
 *   by profit over its real cost basis, per turn spent.
 * - Otherwise: the best buy→sell pair within reach, sized to free holds,
 *   credits and stock, scored by estimated profit per turn (moves + 2 trade
 *   legs).
 *
 * Estimates use the same totals functions the trade transaction uses, at the
 * quoted prices — prices move with stock, so the card says "est.". Returns
 * null when nothing within reach turns a profit.
 */
export function planTradeRoute(input: {
  adjacency: Adjacency;
  from: number;
  ports: RoutePort[];
  /** Free cargo volume (holds minus what's aboard). */
  freeVolume: number;
  credits: number;
  volumes: Record<string, number>;
  cargo: RouteCargoLot[];
  maxHops?: number;
}): TradeRouteHint | null {
  const maxHops = input.maxHops ?? ROUTE_HINT_MAX_HOPS;
  const reach = bfsBall(input.adjacency, input.from, maxHops, ROUTE_HINT_MAX_NODES);
  const ports = input.ports.filter((p) => reach.has(p.sectorNumber));
  const quoteOf = (port: RoutePort, commodity: string) => port.quotes.find((q) => q.commodity === commodity);

  // 1. Sell what's aboard.
  let bestSell: { hint: TradeRouteHint; score: number } | null = null;
  for (const lot of input.cargo) {
    if (lot.units <= 0) continue;
    for (const port of ports) {
      const q = quoteOf(port, lot.commodity);
      if (!q) continue;
      const sellPrice = quoteUnitPrice(q, "sell", lot.units);
      const proceeds = computeSellTotals(sellPrice, lot.units, port.taxRate, port.feePct).total;
      const profit = proceeds - lot.avgCost * lot.units;
      if (profit <= 0) continue;
      const path = bfsPath(input.adjacency, input.from, port.sectorNumber);
      if (!path) continue;
      const hint: TradeRouteHint = {
        kind: "sell",
        commodity: lot.commodity,
        units: lot.units,
        avgCost: lot.avgCost,
        sell: stop(port, sellPrice),
        path,
        estProceeds: proceeds,
        estProfit: profit,
      };
      const score = routeProfitPerTurn(hint);
      if (!bestSell || score > bestSell.score) bestSell = { score, hint };
    }
  }
  if (bestSell) return bestSell.hint;

  // 2. A fresh buy → sell run.
  let bestBuy: { hint: TradeRouteHint; score: number } | null = null;
  for (const buyPort of ports) {
    const pathToBuy = bfsPath(input.adjacency, input.from, buyPort.sectorNumber);
    if (!pathToBuy) continue;
    for (const bq of buyPort.quotes) {
      if (!bq.sells || bq.stock <= 0) continue;
      const volume = input.volumes[bq.commodity] ?? 1;
      const perUnitCost = computeBuyTotals(bq.buyPrice, 1, buyPort.taxRate, buyPort.feePct).total;
      let units = Math.min(Math.floor(input.freeVolume / volume), bq.stock, Math.floor(input.credits / Math.max(1, perUnitCost)));
      // Integer tax/fee floors can make N units dearer than N × one; trim to fit.
      // A lot's unit price rises with its size (#490), so the trim reads the lot price too.
      while (units > 0 && computeBuyTotals(quoteUnitPrice(bq, "buy", units), units, buyPort.taxRate, buyPort.feePct).total > input.credits) units--;
      if (units <= 0) continue;
      const buyPrice = quoteUnitPrice(bq, "buy", units);
      const cost = computeBuyTotals(buyPrice, units, buyPort.taxRate, buyPort.feePct).total;
      for (const sellPort of ports) {
        if (sellPort.portId === buyPort.portId) continue;
        const sq = quoteOf(sellPort, bq.commodity);
        if (!sq) continue;
        const sellPrice = quoteUnitPrice(sq, "sell", units);
        const proceeds = computeSellTotals(sellPrice, units, sellPort.taxRate, sellPort.feePct).total;
        // Profit the way the sale will REPORT it: against the lot's per-unit
        // cost basis (blendAvgCost rounds it), not the raw total paid.
        const profit = proceeds - blendAvgCost(0, 0, units, cost) * units;
        if (profit <= 0) continue;
        const pathToSell = bfsPath(input.adjacency, buyPort.sectorNumber, sellPort.sectorNumber);
        if (!pathToSell || pathToBuy.length + pathToSell.length > maxHops * 2) continue;
        const hint: TradeRouteHint = {
          kind: "buy",
          commodity: bq.commodity,
          units,
          buy: stop(buyPort, buyPrice),
          sell: stop(sellPort, sellPrice),
          pathToBuy,
          pathToSell,
          estCost: cost,
          estProceeds: proceeds,
          estProfit: profit,
        };
        const score = routeProfitPerTurn(hint);
        if (!bestBuy || score > bestBuy.score) bestBuy = { score, hint };
      }
    }
  }
  return bestBuy?.hint ?? null;
}
