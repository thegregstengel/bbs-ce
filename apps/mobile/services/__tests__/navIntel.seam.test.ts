/**
 * Seam mapping tests for the v2.0.14 nav/intel wiring (gap items #31, #37,
 * #38, #40). These pin the SHAPES the screens branch on. The tRPC client is
 * mocked at the seam boundary (services/backend) — nothing here talks to a
 * backend.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const buyIntelMock = vi.fn();
const scannerMock = vi.fn();
const exploredMock = vi.fn();
const ordnanceListMock = vi.fn();

vi.mock("../backend", () => ({
  isPg: () => true,
  trpc: {
    portServices: { buyIntel: { mutate: (...a: unknown[]) => buyIntelMock(...a) } },
    nav: { scanner: { query: (...a: unknown[]) => scannerMock(...a) } },
    navExtras: { exploredSectors: { query: (...a: unknown[]) => exploredMock(...a) } },
    ordnance: { list: { query: (...a: unknown[]) => ordnanceListMock(...a) } },
  },
}));

// screenData pulls in the Firebase auth handle; the native App Check module
// can't load under node, and nothing here needs a real one.
vi.mock("../../config/firebase", () => ({ auth: { currentUser: null } }));

import { deployablesGetDeployed, navGetExploredSectors, portBuyIntel, tavernBuyIntel } from "../actions";
import { getScannerData } from "../screenData";
import { poiLabel, POI_LABELS } from "../poiLabels";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("#37 intel maps NAMED points of interest", () => {
  it("emits one row per POI with the real name and the POI's own type key", async () => {
    buyIntelMock.mockResolvedValue({
      revealed: [
        {
          number: 12,
          region: "fed_space",
          territory: "federation",
          sectorName: null,
          hasPort: true,
          hasPlanet: true,
          pois: [
            { type: "tech", name: "Kessler Fabrication" },
            { type: "planet", name: "Ganymede Reach" },
          ],
        },
      ],
    });
    const res = await portBuyIntel({ portId: "p" });
    expect(res.ok).toBe(true);
    expect(res.data.intel).toEqual([
      { sectorNumber: 12, sectorNum: 12, poiType: "tech", poiName: "Kessler Fabrication", sectorLabel: "fed space" },
      { sectorNumber: 12, sectorNum: 12, poiType: "planet", poiName: "Ganymede Reach", sectorLabel: "fed space" },
    ]);
  });

  it("prefers a bestowed sector name over the region for the location line", async () => {
    buyIntelMock.mockResolvedValue({
      revealed: [
        {
          number: 7,
          region: "middle",
          territory: "unincorporated",
          sectorName: "Vega's Folly",
          hasPort: false,
          hasPlanet: false,
          pois: [{ type: "wormhole", name: "The Long Fall" }],
        },
      ],
    });
    const res = await tavernBuyIntel({ portId: "p" });
    expect(res.data.intel).toEqual([
      { sectorNumber: 7, sectorNum: 7, poiType: "wormhole", poiName: "The Long Fall", sectorLabel: "Vega's Folly" },
    ]);
  });

  it("reports an empty sector honestly instead of inventing a POI", async () => {
    buyIntelMock.mockResolvedValue({
      revealed: [{ number: 3, region: "outer_rim", territory: "unincorporated", sectorName: null, hasPort: false, hasPlanet: false, pois: [] }],
    });
    const res = await portBuyIntel({ portId: "p" });
    // The regression this closes: EVERY reveal used to look like this row.
    expect(res.data.intel).toEqual([
      { sectorNumber: 3, sectorNum: 3, poiType: "deep_space", poiName: "outer rim space" },
    ]);
  });

  it("labels every POI type the server can send — no bare keys leak to the screen", () => {
    // Port archetypes from the market catalog + the non-port kinds + landmarks.
    for (const key of [
      "stardock",
      "federation",
      "standard",
      "depot",
      "agri",
      "tech",
      "mining",
      "research_port",
      "pirate",
      "blackmarket",
      "pirate_haven",
      "merchant_exchange",
      "planet",
      "wormhole",
      "deep_space",
      "derelict_fleet",
      "ancient_ruins",
      "crystal_garden",
      "dead_star",
      "monolith",
    ]) {
      expect(POI_LABELS[key], `missing label for ${key}`).toBeTruthy();
      expect(poiLabel(key)).not.toContain("🌐");
    }
    // Unknown keys degrade, never blank out.
    expect(poiLabel("something_new")).toBe("🌐 something_new");
    expect(poiLabel(null)).toBe("🌐 Unknown");
  });
});

describe("#38 scanner ghost ring + map coordinates", () => {
  it("maps grid coordinates onto position and ghost contacts onto detectedSectors", async () => {
    scannerMock.mockResolvedValue({
      level: 4,
      range: 3,
      sectors: [
        { number: 5, distance: 0, detail: "full", region: "middle", territory: "federation", gridX: 5, gridY: 0, connections: [4, 6], portCount: 1, planetCount: 0, landmarkCount: 0, playerCount: 0, npcCount: 0, hostileNpcCount: 0 },
        { number: 6, distance: 1, detail: "full", region: "middle", territory: null, gridX: 6, gridY: 2, connections: [5], portCount: 0, planetCount: 1, landmarkCount: 0, playerCount: 1, npcCount: 2, hostileNpcCount: 1 },
      ],
      ghostContacts: [
        { number: 1, bearing: "W" },
        { number: 9, bearing: "E" },
      ],
    });
    const res = await getScannerData();
    expect(res.ok).toBe(true);
    expect(res.data.currentSector).toMatchObject({ id: "5", faction: "federation", position: { x: 5, y: 0 } });
    expect(res.data.visibleSectors[0].position).toEqual({ x: 5, y: 0 });
    expect(res.data.visibleSectors[1].position).toEqual({ x: 6, y: 2 });
    // The ring the card renders — id + bearing, nothing else.
    expect(res.data.detectedSectors).toEqual([
      { sectorId: "1", direction: "W" },
      { sectorId: "9", direction: "E" },
    ]);
  });

  it("renders no ring when the server sends none (below the sensor gate)", async () => {
    scannerMock.mockResolvedValue({
      level: 2,
      range: 2,
      sectors: [
        { number: 5, distance: 0, detail: "full", region: "middle", territory: null, gridX: 5, gridY: 0, connections: [], portCount: 0, planetCount: 0, landmarkCount: 0, playerCount: 0, npcCount: 0, hostileNpcCount: 0 },
      ],
      ghostContacts: [],
    });
    const res = await getScannerData();
    expect(res.data.detectedSectors).toEqual([]);
    // Detail tiers still behave: unknown counts stay ABSENT, never zeroed.
    expect(res.data.visibleSectors[0].entities).toMatchObject({ ports: 0, planets: 0 });
  });

  it("omits position rather than emitting NaN when an older server sends no grid", async () => {
    scannerMock.mockResolvedValue({
      level: 1,
      range: 1,
      sectors: [
        { number: 5, distance: 0, detail: "empty", region: "middle", territory: null, connections: [], portCount: null, planetCount: null, landmarkCount: null, playerCount: null, npcCount: null, hostileNpcCount: null },
      ],
    });
    const res = await getScannerData();
    expect(res.data.visibleSectors[0].position).toBeUndefined();
    expect(res.data.currentSector.position).toBeUndefined();
    expect(res.data.detectedSectors).toEqual([]);
  });
});

describe("#40 deployed-ordnance decay preview", () => {
  it("builds the one-line summary the ship screen prints", async () => {
    ordnanceListMock.mockResolvedValue([
      {
        sectorNumber: 6,
        kind: "mines",
        name: "Mines",
        quantity: 100,
        ownerHandle: "Me",
        expiresAt: null,
        decayPerDay: 0.02,
        decayProjection: [
          { day: 1, quantity: 98 },
          { day: 7, quantity: 87 },
          { day: 30, quantity: 55 },
        ],
        decayDaysToEmpty: 96,
      },
    ]);
    const res = await deployablesGetDeployed();
    const row = res.data.deployedSectors[0];
    expect(row).toMatchObject({ sectorNum: "6", quantity: 100, mines: 100, name: "Mines", decayPercent: 2 });
    expect(row.decaySummary).toBe("−2%/day · ~87 in 7d · gone in 96d");
  });

  it("has no decay line at all for kinds that don't decay", async () => {
    ordnanceListMock.mockResolvedValue([
      {
        sectorNumber: 7,
        kind: "cloak_fields",
        name: "Cloak Fields",
        quantity: 1,
        ownerHandle: "Me",
        expiresAt: "2026-08-07T00:00:00.000Z",
        decayPerDay: 0,
        decayProjection: [],
        decayDaysToEmpty: null,
      },
    ]);
    const res = await deployablesGetDeployed();
    const row = res.data.deployedSectors[0];
    expect(row.decaySummary).toBeNull();
    expect(row.expiresAt).toBe("2026-08-07T00:00:00.000Z");
  });

  it("survives an older server that sends no decay fields", async () => {
    ordnanceListMock.mockResolvedValue([
      { sectorNumber: 4, kind: "turrets", quantity: 3, ownerHandle: "Me", expiresAt: null },
    ]);
    const res = await deployablesGetDeployed();
    const row = res.data.deployedSectors[0];
    expect(row.decayPerDay).toBe(0);
    expect(row.decaySummary).toBeNull();
    expect(row.name).toBe("turrets");
  });
});

describe("#31 explored-sectors browser", () => {
  it("forwards the filters and normalises the page for the modal", async () => {
    exploredMock.mockResolvedValue({
      total: 2,
      chartedTotal: 412,
      hasMore: true,
      regions: ["fed_space", "middle"],
      sectors: [
        {
          number: 2,
          region: "fed_space",
          territory: "federation",
          playerName: "Vega's Folly",
          firstVisitedAt: "2026-08-01T00:00:00.000Z",
          lastVisitedAt: "2026-08-04T00:00:00.000Z",
          visitCount: 9,
          note: "good organics",
          favorite: true,
          ports: [{ name: "Kessler Fabrication", archetype: "tech" }],
          planets: [],
          landmarks: [],
          wormholes: 0,
        },
      ],
    });
    const res = await navGetExploredSectors({ limit: 10, offset: 20, search: "kessler", has: "port", favorite: true, sort: "visits" });
    expect(exploredMock).toHaveBeenCalledWith({
      limit: 10,
      offset: 20,
      search: "kessler",
      favorite: true,
      has: "port",
      sort: "visits",
    });
    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({ total: 2, chartedTotal: 412, hasMore: true, regions: ["fed_space", "middle"] });
    expect(res.data.sectors[0]).toMatchObject({
      sectorId: "2",
      sectorNumber: 2,
      playerName: "Vega's Folly",
      visitCount: 9,
      favorite: true,
      ports: [{ name: "Kessler Fabrication", archetype: "tech" }],
      wormholes: 0,
    });
  });

  it("defaults page and sort, and never sends an empty filter key", async () => {
    exploredMock.mockResolvedValue({ total: 0, chartedTotal: 0, hasMore: false, regions: [], sectors: [] });
    await navGetExploredSectors();
    expect(exploredMock).toHaveBeenCalledWith({ limit: 25, offset: 0, sort: "recent" });
  });

  it("surfaces the server's message rather than a blank list on failure", async () => {
    exploredMock.mockRejectedValue(new Error("You must join a season first"));
    const res = await navGetExploredSectors();
    expect(res.ok).toBe(false);
    expect(res.message).toBe("You must join a season first");
  });
});
