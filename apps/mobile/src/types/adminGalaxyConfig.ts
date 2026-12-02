/**
 * Enhanced Admin Galaxy Configuration Interface (Frontend Types)
 * Mirror of the backend types for frontend use
 */

export interface AdminGalaxyConfig {
  // Basic Galaxy Settings
  galaxyId: string;
  name: string;
  seasonId?: string;
  
  // Core Generation Parameters
  seed: string;
  size: number;
  visibility: 'public' | 'private';
  description?: string;
  
  // Economic Parameters
  economic?: {
    portDensity: number;
    portTiers: {
      smallRatio: number;
      mediumRatio: number;  
      largeRatio: number;
    };
    priceVolatility: {
      lowPercent: number;
      mediumPercent: number;
      highPercent: number;
    };
    basePrices: {
      fuel: { min: number; max: number };
      organics: { min: number; max: number };
      equipment: { min: number; max: number };
    };
    taxRateRange: { min: number; max: number };
    spreadRange: { min: number; max: number };
    stockMultiplier: number;
    capacityMultiplier: number;
    tradeRouteDensity: number;
  };
  
  // Combat Parameters
  combat?: {
    pvpEnabled: boolean;
    maxPlayers: number;
    npcEncounterRate: number; // RESERVED - not yet implemented, see issue #95
    defenseStationDensity: number;
    stationFirepower: { min: number; max: number };
    stationShields: { min: number; max: number };
    shipRestockRate: number;
    shipStock: {
      tier1Availability: number;
      tier2Availability: number;
      tier3Availability: number;
      tier4Availability: number;
      tier5Availability: number;
    };
    weaponEffectiveness: number;
    shieldEffectiveness: number;
  };
  
  // Layer Densities
  layerDensities?: {
    standardPorts?: number;
    depotPorts?: number;
    agriPorts?: number;
    techPorts?: number;
    federationPorts?: number;
    piratePorts?: number;
    blackMarketPorts?: number;
    habitablePlanets?: number;
    resourcePlanets?: number;
    gasPlanets?: number;
    blackHoles?: number;
    wormholes?: number;
    nebulas?: number;
    asteroidFields?: number;
    radiationZones?: number;
    ionStorms?: number;
    minefields?: number;
    ancientRuins?: number;
    spaceStations?: number;
    beacons?: number;
  };
  
  // Region Distribution
  regionDistribution?: {
    fedCore: number;
    fedSpace: number;
    inner: number;
    core: number;
    frontier: number;
    outer: number;
    pirate: number;
    deep: number;
    nebula: number;
    unknown: number;
  };
  
  // Connectivity Parameters
  connectivity?: {
    baseDensity: number;
    oneWayChance: number;
    highwayDensity: number;
    isolatedSectorChance: number;
    regionConnectivity?: {
      [regionName: string]: {
        minConnections: number;
        maxConnections: number;
        isolateChance: number;
      };
    };
  };
  
  // Feature Flags
  features?: {
    enablePlanets: boolean;
    enableLandmarks: boolean;
    enableHazards: boolean;
    enableStations: boolean;
    enableMissions: boolean;
    enableBlackMarkets: boolean;
    enablePirateHavens: boolean;
    enableFederationBases: boolean;
    enableDynamicPricing: boolean;
    enableSeasonalEvents: boolean;
    enableTradeRoutes: boolean;
    enableEconomicZones: boolean;
  };
  
  // Victory Conditions
  victoryConditions?: {
    enabled: VictoryCondition[];
    timeLimit?: number;
    creditTarget?: number;
    planetControlTarget?: number;
    sectorExplorationTarget?: number;
    tradeTarget?: number;
    combatTarget?: number;
  };
  
  // Progression Settings
  progression?: {
    xpMultiplier: number;
    creditMultiplier: number;
    levelingCurve: 'linear' | 'exponential' | 'logarithmic';
    maxLevel: number;
    startingCredits: number;
    startingShip: string;
    startingSector?: string;
  };
  
  // Metadata
  createdBy: string;
  createdAt?: any;
  version: string;
  template?: string;
}

export enum VictoryCondition {
  CREDITS = 'credits',
  PLANETS = 'planets',
  EXPLORATION = 'exploration',
  TRADES = 'trades',
  COMBAT = 'combat',
  INFLUENCE = 'influence',
  TIME_LIMIT = 'time_limit'
}

export interface AdminConfigTemplate {
  id: string;
  name: string;
  description: string;
  config: AdminGalaxyConfig;
  category: 'balanced' | 'economic' | 'combat' | 'exploration' | 'hardcore' | 'casual';
  isPublic: boolean;
  createdBy: string;
  createdAt: any;
  usageCount: number;
}

export interface AdminConfigValidation {
  isValid: boolean;
  errors: string[];
  warnings: string[];
  recommendations: string[];
}