/**
 * Territory v2 + topology v3 + ports v2 golden tests (walkthrough items
 * 7/8/9/12/21). Pure-pass determinism, grid-adjacency fabric, connectivity,
 * highway/smuggling-route counts + one-way-ness, contiguous pirate band,
 * territory-correct port pools, and the three-starport placement contract —
 * checked across several seeds.
 */
import { describe, expect, it } from "vitest";
import { isRegistryArchetype } from "../factions.js";
import {
  DEFAULT_MARKET_CATALOG,
  DEFAULT_PORTS_PARAMS,
  DEFAULT_SHIP_CATALOG,
  DEFAULT_TOPOLOGY_PARAMS_V3,
  archetypePoolForV2,
  hashSeed,
  hullStockedAt,
  merchantExchangeSector,
  pirateHavenSector,
  portsPassV2,
  shipyardFactionLabel,
  findDirectionalTraps,
  stitchDirectionalTraps,
  topologyPassV3,
  topologyPassV4,
  validateMarketCatalog,
  validateShipCatalog,
  validateTopologyParamsV3,
  type GeneratedLink,
  type GeneratedSector,
  type ShipCatalog,
  type TopologyV3Result,
} from "../index.js";

const SEEDS = ["alpha", "beta", "gamma", "delta", "epsilon"];

function v3(seedName: string, sectorCount = 300, overrides = {}): TopologyV3Result {
  return topologyPassV3(hashSeed(seedName, "topology", "v3"), {
    ...DEFAULT_TOPOLOGY_PARAMS_V3,
    sectorCount,
    ...overrides,
  });
}

function undirectedReachable(sectors: GeneratedSector[], links: GeneratedLink[]): Set<number> {
  const adjacency = new Map<number, number[]>();
  for (const l of links) {
    adjacency.set(l.fromSector, [...(adjacency.get(l.fromSector) ?? []), l.toSector]);
    adjacency.set(l.toSector, [...(adjacency.get(l.toSector) ?? []), l.fromSector]);
  }
  const seen = new Set([0]);
  const queue = [0];
  while (queue.length) {
    for (const next of adjacency.get(queue.shift()!) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen;
}

describe("topology v3 — grid-adjacency fabric", () => {
  it("is deterministic: same seed ⇒ byte-identical, different seed ⇒ different", () => {
    const a = v3("alpha");
    const b = v3("alpha");
    const c = v3("beta");
    expect(a).toEqual(b);
    expect(JSON.stringify(a)).not.toEqual(JSON.stringify(c));
  });

  it("links every pair of orthogonally-adjacent placed cells, bidirectionally", () => {
    const { sectors, links } = v3("alpha");
    const byCell = new Map(sectors.map((s) => [`${s.gridX},${s.gridY}`, s.number]));
    const linkSet = new Set(links.map((l) => `${l.fromSector}>${l.toSector}`));
    for (const s of sectors) {
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const neighbor = byCell.get(`${s.gridX + dx},${s.gridY + dy}`);
        if (neighbor === undefined) continue;
        expect(linkSet.has(`${s.number}>${neighbor}`)).toBe(true);
        expect(linkSet.has(`${neighbor}>${s.number}`)).toBe(true);
      }
    }
  });

  it("every link connects grid neighbors OR is a highway/route/stitch/diagonal", () => {
    const result = v3("beta");
    const posOf = new Map(result.sectors.map((s) => [s.number, s]));
    const special = new Set(
      [...result.federationHighways, ...result.smugglingRoutes, ...result.connectivityStitches].map(
        (l) => `${l.fromSector}>${l.toSector}`
      )
    );
    for (const l of result.links) {
      const key = `${l.fromSector}>${l.toSector}`;
      const back = `${l.toSector}>${l.fromSector}`;
      if (special.has(key) || special.has(back)) continue;
      const a = posOf.get(l.fromSector)!;
      const b = posOf.get(l.toSector)!;
      expect(Math.max(Math.abs(a.gridX - b.gridX), Math.abs(a.gridY - b.gridY))).toBeLessThanOrEqual(1);
    }
  });

  it("stays connected across seeds (stitch guarantee)", () => {
    for (const seed of SEEDS) {
      const { sectors, links } = v3(seed);
      expect(undirectedReachable(sectors, links).size).toBe(sectors.length);
    }
  });

  it("produces the configured highway count: fed-space endpoints to distant regions, bidirectional", () => {
    const result = v3("gamma", 600, { federationHighways: 4 });
    expect(result.federationHighways).toHaveLength(4);
    const regionOf = new Map(result.sectors.map((s) => [s.number, s.region]));
    const linkSet = new Set(result.links.map((l) => `${l.fromSector}>${l.toSector}`));
    for (const h of result.federationHighways) {
      const ends = [regionOf.get(h.fromSector), regionOf.get(h.toSector)];
      expect(ends.some((r) => r === "fed_core" || r === "fed_space")).toBe(true);
      expect(ends.some((r) => r === "middle" || r === "outer" || r === "outer_rim")).toBe(true);
      expect(linkSet.has(`${h.toSector}>${h.fromSector}`)).toBe(true); // both ways
    }
  });

  it("defaults highway/route counts from sector count (min 2)", () => {
    const small = v3("alpha", 300);
    expect(small.federationHighways.length).toBe(2);
    expect(small.smugglingRoutes.length).toBe(2);
    const big = v3("alpha", 2000);
    expect(big.federationHighways.length).toBe(4);
    expect(big.smugglingRoutes.length).toBe(2);
  });

  it("smuggling routes leave pirate/outer_rim space one-way toward distant sectors", () => {
    for (const seed of SEEDS) {
      const result = v3(seed, 500, { smugglingRoutes: 3 });
      expect(result.smugglingRoutes).toHaveLength(3);
      const byNumber = new Map(result.sectors.map((s) => [s.number, s]));
      const linkSet = new Set(result.links.map((l) => `${l.fromSector}>${l.toSector}`));
      for (const r of result.smugglingRoutes) {
        const from = byNumber.get(r.fromSector)!;
        expect(from.territory === "pirate" || from.region === "outer_rim").toBe(true);
        // One-way: no reverse row rides along with the route itself.
        expect(linkSet.has(`${r.toSector}>${r.fromSector}`)).toBe(false);
      }
    }
  });

  it("rejects bad params", () => {
    expect(validateTopologyParamsV3({ ...DEFAULT_TOPOLOGY_PARAMS_V3, pirateBandFraction: 0 })).not.toEqual([]);
    expect(validateTopologyParamsV3({ ...DEFAULT_TOPOLOGY_PARAMS_V3, diagonalFraction: 1.5 })).not.toEqual([]);
    expect(validateTopologyParamsV3({ ...DEFAULT_TOPOLOGY_PARAMS_V3, federationHighways: -1 })).not.toEqual([]);
    expect(validateTopologyParamsV3(DEFAULT_TOPOLOGY_PARAMS_V3)).toEqual([]);
  });
});

describe("topology v4 — the directional escape guarantee (the Lucifer bug)", () => {
  const v4 = (seedName: string, sectorCount = 300, overrides = {}) =>
    topologyPassV4(hashSeed(seedName, "topology", "v4"), { ...DEFAULT_TOPOLOGY_PARAMS_V3, sectorCount, ...overrides });

  it("v3 provably ships directional traps at default params (why v4 exists)", () => {
    // Numeric-seed sweep: ~6% of seeds trap a rim sector behind inbound
    // one-ways. Find one and pin it, so this test documents the defect.
    let trapped = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const r = topologyPassV3(seed, { ...DEFAULT_TOPOLOGY_PARAMS_V3, sectorCount: 500 });
      const traps = findDirectionalTraps(r.sectors.map((s) => s.number), r.links);
      if (traps.cannotReachZero.length > 0) trapped++;
    }
    expect(trapped).toBeGreaterThan(0);
  });

  it("v4 is strongly connected across seeds — no trap sectors, no orphan sectors", () => {
    for (let seed = 1; seed <= 60; seed++) {
      const r = topologyPassV4(seed, { ...DEFAULT_TOPOLOGY_PARAMS_V3, sectorCount: 500 });
      const traps = findDirectionalTraps(r.sectors.map((s) => s.number), r.links);
      expect(traps.cannotReachZero).toEqual([]);
      expect(traps.unreachableFromZero).toEqual([]);
    }
  });

  it("is deterministic and is exactly v3 + its directional stitches", () => {
    const a = v4("alpha");
    const b = v4("alpha");
    expect(a).toEqual(b);
    const base = topologyPassV3(hashSeed("alpha", "topology", "v4"), { ...DEFAULT_TOPOLOGY_PARAMS_V3, sectorCount: 300 });
    expect(a.links.length).toBe(base.links.length + a.directionalStitches.length);
    expect(a.sectors).toEqual(base.sectors);
  });

  it("stitchDirectionalTraps is idempotent and only ever adds bidirectional pairs", () => {
    for (const name of SEEDS) {
      const r = v4(name);
      // Already strongly connected → a second pass adds nothing.
      expect(
        stitchDirectionalTraps(
          r.sectors.map((s) => ({ number: s.number, gridX: s.gridX, gridY: s.gridY })),
          r.links
        )
      ).toEqual([]);
      // Every stitch arrives with its reverse.
      const set = new Set(r.directionalStitches.map((l) => `${l.fromSector}>${l.toSector}`));
      for (const l of r.directionalStitches) expect(set.has(`${l.toSector}>${l.fromSector}`)).toBe(true);
    }
  });

  it("repairs a hand-built trap: inbound-only sector gets a bidirectional way out", () => {
    // 0 ↔ 1, and 1 → 2 one-way: sector 2 is undirected-connected but trapped.
    const sectors = [
      { number: 0, gridX: 0, gridY: 0 },
      { number: 1, gridX: 1, gridY: 0 },
      { number: 2, gridX: 2, gridY: 0 },
    ];
    const links = [
      { fromSector: 0, toSector: 1 },
      { fromSector: 1, toSector: 0 },
      { fromSector: 1, toSector: 2 },
    ];
    expect(findDirectionalTraps([0, 1, 2], links).cannotReachZero).toEqual([2]);
    const stitches = stitchDirectionalTraps(sectors, links);
    // Nearest healthy sector to 2 is 1 — stitched both ways (2→1 is the
    // escape; 1→2 already existed so only the missing direction is added).
    expect(stitches).toEqual([{ fromSector: 2, toSector: 1 }]);
    expect(findDirectionalTraps([0, 1, 2], [...links, ...stitches]).cannotReachZero).toEqual([]);
  });
});

describe("territory v2 — contiguous pirate band", () => {
  const dist = (s: GeneratedSector) => Math.hypot(s.gridX, s.gridY);

  it("claims ~pirateBandFraction of sectors as one outermost band, across seeds", () => {
    for (const seed of SEEDS) {
      const { sectors } = v3(seed, 400);
      const pirate = sectors.filter((s) => s.territory === "pirate");
      expect(pirate.length).toBe(Math.round(400 * DEFAULT_TOPOLOGY_PARAMS_V3.pirateBandFraction));

      // Contiguity by distance ordering: every non-pirate, non-federation
      // sector sits INSIDE the band's inner edge — no lawful pockets beyond
      // it. (Epsilon: cells on the same radius ring tie and split by number.)
      const bandInnerEdge = Math.min(...pirate.map(dist));
      for (const s of sectors) {
        if (s.territory === "unincorporated") expect(dist(s)).toBeLessThanOrEqual(bandInnerEdge + 1e-9);
      }
      // Federation stays the fed_core+fed_space rule.
      for (const s of sectors) {
        expect(s.territory === "federation").toBe(s.region === "fed_core" || s.region === "fed_space");
      }
    }
  });

  it("never claims sector 0 or federation space for the band", () => {
    for (const seed of SEEDS) {
      const { sectors } = v3(seed);
      expect(sectors.find((s) => s.number === 0)!.territory).toBe("federation");
      for (const s of sectors) {
        if (s.territory === "pirate") expect(["fed_core", "fed_space"]).not.toContain(s.region);
      }
    }
  });
});

describe("ports v2 — territory-correct pools", () => {
  it("pirate territory pools ONLY underworld archetypes; blackmarket exists nowhere else", () => {
    expect(archetypePoolForV2("outer_rim", "pirate")).toEqual(["pirate", "blackmarket"]);
    expect(archetypePoolForV2("outer", "pirate")).toEqual(["pirate", "blackmarket"]);
    for (const region of ["fed_core", "fed_space", "inner", "middle", "outer", "outer_rim"] as const) {
      const pool = archetypePoolForV2(region, "unincorporated");
      expect(pool).not.toContain("blackmarket");
    }
    // Pirate bases still roam outer/outer_rim unincorporated space.
    expect(archetypePoolForV2("outer", "unincorporated")).toContain("pirate");
    expect(archetypePoolForV2("outer_rim", "unincorporated")).toContain("pirate");
    expect(archetypePoolForV2("middle", "unincorporated")).not.toContain("pirate");
  });

  it("generated galaxies never place blackmarkets outside pirate territory, across seeds", () => {
    for (const seed of SEEDS) {
      const { sectors } = v3(seed, 400);
      const ports = portsPassV2(hashSeed(seed, "ports", "v2"), DEFAULT_PORTS_PARAMS, sectors, DEFAULT_MARKET_CATALOG);
      const territoryOf = new Map(sectors.map((s) => [s.number, s.territory]));
      for (const p of ports) {
        if (p.archetype === "blackmarket") expect(territoryOf.get(p.sectorNumber)).toBe("pirate");
        if (territoryOf.get(p.sectorNumber) === "pirate") {
          expect(["pirate", "blackmarket", "pirate_haven"]).toContain(p.archetype);
        }
      }
    }
  });
});

describe("ports v2 — the three starports", () => {
  it("places exactly one stardock, one pirate haven, one merchant exchange, across seeds", () => {
    for (const seed of SEEDS) {
      const { sectors } = v3(seed, 400);
      const ports = portsPassV2(hashSeed(seed, "ports", "v2"), DEFAULT_PORTS_PARAMS, sectors, DEFAULT_MARKET_CATALOG);
      expect(ports.filter((p) => p.archetype === "stardock")).toHaveLength(1);
      expect(ports.filter((p) => p.archetype === "pirate_haven")).toHaveLength(1);
      expect(ports.filter((p) => p.archetype === "merchant_exchange")).toHaveLength(1);
      expect(ports.find((p) => p.archetype === "stardock")!.sectorNumber).toBe(0);
      expect(ports.find((p) => p.archetype === "pirate_haven")!.name).toBe("Pirate Haven");
      expect(ports.find((p) => p.archetype === "merchant_exchange")!.name).toBe("The Merchant Exchange");
    }
  });

  it("centers the pirate haven in the band: pirate territory, minimal gap to the band's middle distance", () => {
    for (const seed of SEEDS) {
      const { sectors } = v3(seed, 400);
      const haven = pirateHavenSector(sectors);
      const band = sectors.filter((s) => s.territory === "pirate");
      const dist = (s: GeneratedSector) => Math.hypot(s.gridX, s.gridY);
      expect(band.map((s) => s.number)).toContain(haven);
      const center = (Math.min(...band.map(dist)) + Math.max(...band.map(dist))) / 2;
      const havenGap = Math.abs(dist(sectors.find((s) => s.number === haven)!) - center);
      for (const s of band) expect(havenGap).toBeLessThanOrEqual(Math.abs(dist(s) - center));
    }
  });

  it("puts the exchange in the middle band, away from both other starports, deterministically", () => {
    for (const seed of SEEDS) {
      const { sectors } = v3(seed, 400);
      const haven = pirateHavenSector(sectors);
      const exchange = merchantExchangeSector(sectors, haven);
      const sector = sectors.find((s) => s.number === exchange)!;
      expect(sector.region).toBe("middle");
      expect(exchange).not.toBe(0);
      expect(exchange).not.toBe(haven);
      expect(merchantExchangeSector(sectors, haven)).toBe(exchange); // no RNG involved
    }
  });

  it("starport placement is deterministic end-to-end", () => {
    const { sectors } = v3("alpha", 400);
    const a = portsPassV2(hashSeed("alpha", "ports", "v2"), DEFAULT_PORTS_PARAMS, sectors, DEFAULT_MARKET_CATALOG);
    const b = portsPassV2(hashSeed("alpha", "ports", "v2"), DEFAULT_PORTS_PARAMS, sectors, DEFAULT_MARKET_CATALOG);
    expect(a).toEqual(b);
  });
});

describe("market catalog — starport archetypes", () => {
  it("the default catalog (with both starports) validates clean", () => {
    expect(validateMarketCatalog(DEFAULT_MARKET_CATALOG)).toEqual([]);
  });

  it("pirate haven: full pirate services incl. blackmarket, tax-free, anchors match the pirate base", () => {
    const haven = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "pirate_haven")!;
    const base = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "pirate")!;
    for (const service of ["banking", "shipyard", "repair", "upgrade", "blackmarket", "recruitment", "supplies"]) {
      expect(haven.services).toContain(service);
    }
    expect(haven.underworld).toBe(true);
    expect(DEFAULT_MARKET_CATALOG.taxTable.pirate_haven!.rate).toBe(0);
    for (const key of Object.keys(base.commodities)) {
      expect(haven.commodities[key]!.anchorBuy).toBe(base.commodities[key]!.anchorBuy);
      expect(haven.commodities[key]!.maxStock).toBeGreaterThan(base.commodities[key]!.maxStock);
    }
  });

  it("merchant exchange: deepest pools + lowest lawful tax, priceboard, NO blackmarket/tavern", () => {
    const exchange = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "merchant_exchange")!;
    expect(exchange.services).toContain("priceboard");
    expect(exchange.services).not.toContain("blackmarket");
    expect(exchange.services).not.toContain("tavern");
    // "no bounty office" used to be asserted by that tavern line, which does
    // not follow — the office was gated on `banking`, which the Exchange HAS,
    // so it had a working registry while this test claimed otherwise. The
    // office now keys off the registry archetypes, so assert the real thing.
    expect(isRegistryArchetype("merchant_exchange")).toBe(false);
    expect(isRegistryArchetype("stardock")).toBe(true);
    expect(isRegistryArchetype("pirate_haven")).toBe(true);
    expect(exchange.underworld).toBe(false);

    const exchangeTax = DEFAULT_MARKET_CATALOG.taxTable.merchant_exchange!.rate;
    for (const [key, row] of Object.entries(DEFAULT_MARKET_CATALOG.taxTable)) {
      const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === key)!;
      if (!archetype.underworld) {
        expect(exchangeTax).toBeLessThanOrEqual(row.rate);
      }
    }
    for (const other of DEFAULT_MARKET_CATALOG.archetypes) {
      if (other.key === "merchant_exchange") continue;
      for (const [key, row] of Object.entries(exchange.commodities)) {
        expect(row.maxStock).toBeGreaterThanOrEqual(other.commodities[key]?.maxStock ?? 0);
      }
    }
    // Every commodity sold, both directions of the board useful.
    expect(Object.values(exchange.commodities).every((c) => c.sells)).toBe(true);
  });

  it("no priceboard service anywhere but the exchange (the board stays unique)", () => {
    for (const a of DEFAULT_MARKET_CATALOG.archetypes) {
      if (a.key !== "merchant_exchange") expect(a.services).not.toContain("priceboard");
    }
  });
});

describe("ship catalog — hull-line stocking", () => {
  it("the default catalog (with the exchange's line entry) validates clean", () => {
    expect(validateShipCatalog(DEFAULT_SHIP_CATALOG)).toEqual([]);
  });

  it("factions §6 stocking: each capital = own line + neutral spine; exchange = neutral spine only", () => {
    const stardockEntry = DEFAULT_SHIP_CATALOG.soldAt.stardock!;
    const havenEntry = DEFAULT_SHIP_CATALOG.soldAt.pirate_haven!;
    const exchangeEntry = DEFAULT_SHIP_CATALOG.soldAt.merchant_exchange!;
    expect(shipyardFactionLabel(stardockEntry)).toBe("Federation");
    expect(shipyardFactionLabel(havenEntry)).toBe("Pirate");
    expect(shipyardFactionLabel(exchangeEntry)).toBe("Neutral");

    const purchasable = DEFAULT_SHIP_CATALOG.classes.filter((c) => c.cost > 0);

    const stardock = purchasable.filter((c) => hullStockedAt(stardockEntry, c));
    expect(stardock.length).toBe(42); // fed line (21) + neutral spine (21) — T1–T7 (W3 #379)
    expect(new Set(stardock.map((c) => c.role))).toEqual(
      new Set(["patrol", "enforcer", "dreadnought", "trading", "war", "balanced"])
    );
    expect(stardock.some((c) => c.faction === "Pirate")).toBe(false);

    const haven = purchasable.filter((c) => hullStockedAt(havenEntry, c));
    expect(haven.length).toBe(42); // pirate line (21) + neutral spine (21)
    expect(new Set(haven.map((c) => c.role))).toEqual(
      new Set(["smuggling", "raider", "corsair", "trading", "war", "balanced"])
    );
    expect(haven.some((c) => c.faction === "Federation")).toBe(false);

    const exchange = purchasable.filter((c) => hullStockedAt(exchangeEntry, c));
    expect(exchange.length).toBe(21); // the neutral spine ONLY (item 21)
    expect(exchange.every((c) => c.faction === null)).toBe(true);
  });

  it("rejects line entries that name unknown roles or empty lines", () => {
    const withBadRole: ShipCatalog = {
      ...DEFAULT_SHIP_CATALOG,
      soldAt: { ...DEFAULT_SHIP_CATALOG.soldAt, merchant_exchange: { lines: [{ faction: "Federation", roles: ["battle"] }] } },
    };
    expect(validateShipCatalog(withBadRole).some((e) => e.includes("no purchasable Federation hulls with role battle"))).toBe(true);
    const withEmpty: ShipCatalog = {
      ...DEFAULT_SHIP_CATALOG,
      soldAt: { ...DEFAULT_SHIP_CATALOG.soldAt, merchant_exchange: { lines: [] } },
    };
    expect(validateShipCatalog(withEmpty).some((e) => e.includes("lines must be a non-empty array"))).toBe(true);
  });
});
