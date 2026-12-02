/**
 * Planet tab shared types (3.0 E4, #510). `PlanetData` is the planetGetInfo
 * read model the screen already held; it moved here so every extracted Panel
 * can type its slice without importing the screen.
 */
export type Commodity = 'fuel' | 'organics' | 'equipment';

export interface PlanetData {
  id: string;
  name: string;
  description?: string | null;
  sectorId: string;
  ownerId?: string;
  corpId?: string;
  claimedAt?: any;
  population: number;
  populationCap: number;
  storage: {
    fuel: number;
    organics: number;
    equipment: number;
  };
  storageCap: number;
  structures: {
    warehouse: number;
    habitat: number;
    factory: number;
    shield: number;
    barracks?: number;
    citadel?: number;
  };
  garrison: {
    fighters: number;
    fightersCap: number;
  };
  dailyOutput?: {
    fuel: number;
    organics: number;
    equipment: number;
    perDay?: { fuel: number; organics: number; equipment: number };
  };
  productionReady?: boolean;
  /** Auto-collect readout (server-computed; 2026-09-22). */
  production?: {
    autoCollect: boolean;
    perCycle: { fuel: number; organics: number; equipment: number };
    perCycleVolume: number;
    cyclesPerDay: number;
    exportCreditsPerCycle: number;
    storageUsed: number;
    storageFree: number;
    overflowPerCycle: number;
    overflowNote: string | null;
  } | null;
  nextTick?: any;
  lastTick?: any;
  truceUntil?: any;
  canManage?: boolean;
  canAccess?: boolean;
  ownerName?: string;
  corpName?: string;
  tradingPostId?: string | null;
  /** Display name incl. any season-insignia post title ("«name» — Imperial Charter"). */
  tradingPostName?: string | null;
  tradingPostLevel?: number;
  tradingPostStock?: { fuel: number; organics: number; equipment: number } | null;
  tradingPostStockCap?: { fuel: number; organics: number; equipment: number } | null;
  claimCost?: number;
  exportCreditsPerUnit?: number;
  exportIncomePerTick?: number;
  exportIncomePerDay?: number;
  starbase?: {
    built?: boolean;
    vault?: { credits?: number; items?: Record<string, number> };
  };
  /** pg wire config (v2.0.7 #3) — no client mirrors. */
  starbaseCost?: number;
  /** Classic structure top (5) — the starbase bar, pinned (#378). */
  structureMaxLevel?: number;
  /** #378: the real build cap (8) — levels above structureMaxLevel are captain-gated. */
  structureLevelCap?: number;
  /** #378: each level above structureMaxLevel with THIS captain's gate state. */
  structureLevelGates?: Array<{
    level: number;
    minLevel: number | null;
    minLegend: number | null;
    unlocked: boolean;
    blockedReason: string | null;
  }>;
  /** #587: next→cap ladder with cumulative cost + gate per structure. */
  structureUpgradeLadders?: Record<
    string,
    Array<{
      level: number;
      cost: number;
      cumulativeCost: number;
      unlocked: boolean;
      blockedReason: string | null;
    }>
  >;
  /** pg corp storage-policy honesty (#8) — what THIS caller may do. */
  storageDeposit?: boolean;
  garrisonDeploy?: boolean;
  garrisonWithdraw?: boolean;
  storageWithdraw?: boolean;
  /**
   * Planetary minelaying (planet-sector-defense spec §7) — pg only; null on
   * legacy, which hides the card. Every number is server-computed: the
   * client mirrors no cost, no cap and no gate.
   */
  mineLayRules?: {
    enabled: boolean;
    fightersPerMine: number;
    creditCost: number;
    maxPerLay: number;
    minBarracksLevel: number;
    sectorMines: number;
    sectorCap: number;
    ownerMines: number;
    ownerCap: number;
    maxLayable: number;
    canLay: boolean;
    blockedReason: string | null;
  } | null;
  /**
   * Planet armory (#376) — barracks-built torps + garrison fighters above the
   * standing reserve, loadable onto a landed ship. Owner/corp only; null hides
   * the card. Server-computed: no client mirror of caps, rates or the reserve.
   */
  armory?: {
    torps: number;
    torpCap: number;
    torpsPerTick: number;
    fightersPerTick: number;
    garrisonReserve: number;
    loadableFighters: number;
    shipRoom: { fighters: number; torps: number } | null;
    turnCost: number;
    canLoad: boolean;
    blockedReason: string | null;
  } | null;
  /** pg trading post extras (#4). */
  tradingPostAccrued?: number | null;
  tradingPostRules?: {
    buildCost: number;
    upgradeCostPerLevel: number;
    maxLevel: number;
    unitsPerTickPerLevel: number;
    priceFactor: number;
    /** Auto-restock from planet storage on the 4h tick (gap #41). */
    autoRestock?: boolean;
    restockUnitsPerLevelPerTick?: number;
    stockCapPerLevel?: number;
    /** #355: the shelf sells into a same-sector port at its live price. */
    localPortSales?: boolean;
    /** #356: share of the till banked to the owner every tick. */
    tillAutoBankPct?: number;
  } | null;
  /** #355: the same-sector port this post sells into (null = market-floor storefront). */
  tradingPostLocalPort?: { id: string; name: string } | null;
  /**
   * #353 payback on every build button — server-computed from the tick's own
   * functions (owner/corp only; null otherwise). The client mirrors no math.
   */
  payback?: {
    cyclesPerDay: number;
    incomePerDay: { dividend: number; storedValue: number; total: number };
    storageLimited: boolean;
    structures: Record<string, { kind: 'income' | 'capacity' | 'defense'; paybackDays: number | null; deltaCreditsPerDay: number; note: string }>;
    tradingPost: { toLevel: number; cost: number; paybackDays: number | null; deltaCreditsPerDay: number; note: string } | null;
  } | null;
  /**
   * Whether THIS caller may rob the post's till, and the one reason if not.
   * Server-computed (jobs robTradingPost constants) — no client mirror of the
   * alignment gate or the loot share.
   */
  tradingPostRobRules?: {
    canRob: boolean;
    blockedReason: string | null;
    alignmentGate: number;
    share: number;
    alignmentDelta: number;
  } | null;
}

/** What every Planet panel gets: the planet, its id, and the two reloads. */
export interface PlanetPanelProps {
  planetId: string;
  planet: PlanetData;
  /** Re-read planetGetInfo (+ starbase read model). */
  reloadPlanet: () => Promise<void>;
  /** Re-read the ship (cargo, sector). */
  reloadShip: () => Promise<void>;
}

export const titleCase = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
