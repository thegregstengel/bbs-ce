/**
 * Launch market catalog — the spec §2/§3/§8 tables as data (signed off
 * 2026-07-08, PR #17). Seeded into game_config; after that the DB rows are
 * authoritative and this constant is only the seed source + test fixture.
 *
 * trading_post is deliberately absent: player trading posts arrive with the
 * planets module and their catalog row (owner-stocked sells, host-region
 * anchors) needs that machinery.
 */
import type { MarketCatalog, PortArchetypeRow } from "./market-catalog.js";

/** Sold commodities keep a deep baseline (0.5×max); buy-only rows a 0.25×max buffer. */
function commodityRow(sells: boolean, anchorBuy: number, maxStock: number) {
  return { sells, anchorBuy, maxStock, baselineStock: Math.round(maxStock * (sells ? 0.5 : 0.25)) };
}

function archetype(
  key: string,
  name: string,
  opts: {
    underworld?: boolean;
    pressureEligible: boolean;
    restockRatePerTick?: number;
    services?: string[];
    /** [anchorBuy, maxStock, sells] per commodity. */
    fuel: [number, number, boolean];
    organics: [number, number, boolean];
    equipment: [number, number, boolean];
  }
): PortArchetypeRow {
  return {
    key,
    name,
    underworld: opts.underworld ?? false,
    pressureEligible: opts.pressureEligible,
    restockRatePerTick: opts.restockRatePerTick ?? 0.15,
    services: opts.services ?? ["trading"],
    commodities: {
      fuel: commodityRow(opts.fuel[2], opts.fuel[0], opts.fuel[1]),
      organics: commodityRow(opts.organics[2], opts.organics[0], opts.organics[1]),
      equipment: commodityRow(opts.equipment[2], opts.equipment[0], opts.equipment[1]),
    },
  };
}

export const DEFAULT_MARKET_CATALOG: MarketCatalog = {
  commodities: [
    { key: "fuel", name: "Fuel", volumePerUnit: 1, tags: [] },
    { key: "organics", name: "Organics", volumePerUnit: 1, tags: [] },
    { key: "equipment", name: "Equipment", volumePerUnit: 2, tags: [] },
  ],
  archetypes: [
    archetype("stardock", "Stardock", {
      pressureEligible: false,
      restockRatePerTick: 1.0, // drift snaps home every tick — the "infinite hub" without a code special-case
      // `supplies` (2026-07-15): all three starports carry the Supply shop —
      // deployables (items catalog) + provisions sell where it operates.
      services: ["trading", "banking", "shipyard", "tavern", "repair", "recruitment", "defense", "supplies"],
      fuel: [125, 1_000_000, true],
      organics: [150, 1_000_000, true],
      equipment: [625, 1_000_000, true],
    }),
    archetype("federation", "Federation Port", {
      // #344: every ordinary port saturates under volume; only the three
      // capitals (stardock/pirate_haven/merchant_exchange) are infinite hubs.
      pressureEligible: true,
      services: ["trading", "banking", "repair", "defense"],
      fuel: [150, 50_000, true],
      organics: [170, 30_000, true],
      equipment: [750, 40_000, true],
    }),
    archetype("standard", "Trading Port", {
      pressureEligible: true,
      fuel: [115, 20_000, true],
      organics: [135, 15_000, true],
      equipment: [550, 18_000, true],
    }),
    archetype("depot", "Fuel Depot", {
      pressureEligible: true,
      fuel: [90, 80_000, true],
      organics: [215, 5_000, false],
      equipment: [600, 10_000, false],
    }),
    archetype("agri", "Agricultural Port", {
      services: ["trading", "supplies"],
      pressureEligible: true,
      fuel: [160, 8_000, false],
      organics: [75, 60_000, true],
      equipment: [850, 5_000, false],
    }),
    archetype("tech", "Tech Port", {
      pressureEligible: true,
      services: ["trading", "upgrade"],
      fuel: [135, 5_000, false],
      organics: [155, 8_000, false],
      equipment: [375, 50_000, true],
    }),
    archetype("mining", "Mining Port", {
      pressureEligible: true,
      fuel: [105, 25_000, true],
      organics: [240, 2_000, false],
      equipment: [550, 15_000, true],
    }),
    archetype("research_port", "Research Port", {
      pressureEligible: true,
      services: ["trading", "research"],
      fuel: [145, 8_000, false],
      organics: [185, 3_000, false],
      equipment: [350, 30_000, true],
    }),
    archetype("pirate", "Pirate Base", {
      underworld: true,
      // #344: every ordinary port saturates under volume; only the three
      // capitals (stardock/pirate_haven/merchant_exchange) are infinite hubs.
      pressureEligible: true,
      services: ["trading", "blackmarket", "tavern"],
      fuel: [100, 15_000, true],
      organics: [125, 12_000, true],
      equipment: [500, 25_000, true],
    }),
    archetype("blackmarket", "Black Market", {
      underworld: true,
      // #344: every ordinary port saturates under volume; only the three
      // capitals (stardock/pirate_haven/merchant_exchange) are infinite hubs.
      pressureEligible: true,
      services: ["trading", "blackmarket"],
      fuel: [80, 3_000, true],
      organics: [100, 5_000, true],
      equipment: [300, 15_000, true],
    }),
    // ── Starports (walkthrough items 8/12/21) — exactly one of each per
    // galaxy, placed by ports@v2 (stardock above stays the sector-0 capital).
    archetype("pirate_haven", "Pirate Haven", {
      underworld: true,
      pressureEligible: false,
      restockRatePerTick: 0.5, // starport logistics: deep and fast, short of stardock's snap-home
      // `tavern` (mercenaries spec §9 Q1, default answer): the pirate
      // starport hires Cutthroats like its base archetype does. The Exchange
      // deliberately stays tavern-less. Hiring itself is gated by the
      // `mercenaries` config's hiringArchetypes map, so live galaxies whose
      // stored catalog predates this row still recruit here.
      services: ["trading", "banking", "shipyard", "repair", "upgrade", "blackmarket", "recruitment", "supplies", "tavern"],
      // Anchors match the pirate base; pools run several times deeper.
      fuel: [100, 60_000, true],
      organics: [125, 50_000, true],
      equipment: [500, 100_000, true],
    }),
    archetype("merchant_exchange", "The Merchant Exchange", {
      pressureEligible: false,
      restockRatePerTick: 1.0, // the trader hub restocks like the capital
      // Priceboard is the Exchange's unique service; deliberately NO bounty
      // office (tavern), NO blackmarket, no customs anything.
      // "defense" sells defense contracts (§16) — the Exchange and lawful hubs
      // only; the Pirate Haven deliberately does NOT sell law.
      services: ["trading", "banking", "shipyard", "repair", "upgrade", "recruitment", "supplies", "priceboard", "defense"],
      // Deepest pools in the galaxy with balanced anchors — priced above
      // every specialist so the ordering invariant (specialist owns the
      // discount) holds; the Exchange wins on depth + tax, not anchor price.
      fuel: [110, 2_000_000, true],
      organics: [130, 2_000_000, true],
      equipment: [520, 2_000_000, true],
    }),
  ],
  taxTable: {
    stardock: { rate: 0.02 },
    federation: { rate: 0.05 },
    standard: { rate: 0.02 },
    depot: { rate: 0.01 },
    agri: { rate: 0.04 },
    tech: { rate: 0.03 },
    mining: { rate: 0.02 },
    research_port: { rate: 0.05 },
    pirate: { rate: 0 },
    blackmarket: { rate: 0 },
    pirate_haven: { rate: 0 },
    merchant_exchange: { rate: 0.005 }, // the lowest LAWFUL tax in the galaxy (item 12: "lowest fees")
  },
  tuning: {
    swingMax: 0.28,
    sellFactor: 0.9,
    pressureRatePerUnit: 0.0001,
    pressureCap: 2.0,
    pressureDecayPerTick: 1000,
    portFeePct: 0.01,
  },
};
