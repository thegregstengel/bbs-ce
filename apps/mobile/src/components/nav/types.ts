/** Nav screen payload shapes (3.0 E2, #508) — what `getNavScreenData` sends. */

export interface POI {
  id: string;
  name: string;
  type: string;
  description?: string | null;
}

export interface SectorData {
  sectorId: string;
  /** Player-bestowed name (season insignia), e.g. "Sector 1832 · Vega's Folly". */
  sectorName?: string | null;
  /** #407: the pilot's own landing (planet id + name), null when in space. */
  landedOn?: { planetId: string; planetName: string } | null;
  region: string;
  territory?: string;
  neighbors: string[];
  pois: {
    ports: POI[];
    planets: POI[];
    landmarks: POI[];
    /**
     * ALWAYS EMPTY. The seam hardcodes `stations: []` and nothing in the
     * backend has ever written the `stations` table, so no consumer reads
     * this. Kept only to describe the payload the seam actually sends —
     * do not build on it without a producer.
     */
    stations: POI[];
    starports?: (string | POI)[];
    /** Player-built shops — their own list, never folded into `ports`. */
    tradingPosts?: Array<{
      id: string;
      planetId: string;
      name: string;
      level: number;
      ownerHandle: string | null;
      mine: boolean;
      hasStock: boolean;
    }>;
  };
  hazards: string[];
  wormholes?: Array<{
    id: string;
    name: string;
    stability: string;
    bidirectional: boolean;
    destination: string;
  }>;
  npcs?: Array<{
    type: string;
    name?: string;
    [key: string]: any;
  }>;
  players: Array<{
    id: string;
    gamerName: string;
    shipName?: string;
    shipClass: string;
    alignment: string;
    lastActive: any;
  }>;
}
