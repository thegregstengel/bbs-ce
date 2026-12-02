/**
 * Write-time config validation (worklist 4.9) — the registry behind
 * `admin.config.set`.
 *
 * THE CARDINAL CONSTRAINT under test: a write validator must never be
 * stricter than the load path, or a live, working row would stop re-saving.
 * Safety is by construction — each registered key runs the SAME validator its
 * loader runs, over the SAME merge the loader applies — and this suite pins
 * the three faces of that per key:
 *
 *   (a) the shipped DEFAULT for the key passes (the row every new galaxy
 *       stores verbatim);
 *   (b) where the loader merges the stored row over defaults, a representative
 *       PARTIAL row passes (partial rows are legal in storage);
 *   (c) one clearly-broken paste — a value the loader would also refuse —
 *       is rejected with a non-empty error list.
 *
 * Pure unit test: no DB, no server. The registry is a pure function.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_BOUNTY_CONFIG,
  DEFAULT_CAPTURE_CONFIG,
  DEFAULT_CONTRABAND_CATALOG,
  DEFAULT_CORP_ALIGNMENT_CONFIG,
  DEFAULT_DEFENSE_CONTRACT_CONFIG,
  DEFAULT_DIPLOMACY_CONFIG,
  DEFAULT_EVENT_TEMPLATE_CATALOG,
  DEFAULT_FACTION_CONFIG,
  DEFAULT_INTEL_CONFIG,
  DEFAULT_BANK_CONFIG,
  DEFAULT_LUXURY_CATALOG,
  DEFAULT_GOALS_CATALOG,
  DEFAULT_HAZARD_DAMAGE_CONFIG,
  DEFAULT_ITEMS_CATALOG,
  DEFAULT_LIMPET_CONFIG,
  DEFAULT_MARKET_CATALOG,
  DEFAULT_MERCENARIES_CONFIG,
  DEFAULT_META_SOCIAL_CONFIG,
  DEFAULT_NPC_TABLES,
  DEFAULT_ORDNANCE_CATALOG,
  DEFAULT_PLANET_CONFIG,
  DEFAULT_PROGRESSION_CONFIG,
  DEFAULT_ROLES_CONFIG,
  DEFAULT_SEASON_CONFIG,
  DEFAULT_SEASON_SCORING_CONFIG,
  DEFAULT_SHIP_CATALOG,
  DEFAULT_SIGNUP_CONFIG,
  DEFAULT_SMUGGLING_CONFIG,
  DEFAULT_STREAKS_CONFIG,
  DEFAULT_TECHHUB_CATALOG,
  DEFAULT_TRADER_INTERACTIONS_CONFIG,
  DEFAULT_TURN_COSTS_CONFIG,
  NEXT_SEASON_HULL_ECONOMY_CONFIG,
} from "@bbs/domain";
import { VALIDATED_CONFIG_KEYS, validateConfigForWrite } from "../util/configValidators.js";

/** A stored ship catalog as live pre-hull galaxies hold it: no hull fields, no epic classes. */
function preHullShipCatalog() {
  const raw = structuredClone(DEFAULT_SHIP_CATALOG) as unknown as Record<string, unknown> & {
    classes: Array<{
      epic?: boolean;
      baseStats: Record<string, number>;
      upgradeCaps: Record<string, number>;
      baseCosts: Record<string, number>;
    }>;
  };
  delete raw.restock;
  raw.classes = raw.classes
    .filter((c) => !c.epic)
    .map((c) => {
      delete c.baseStats.hull;
      delete c.upgradeCaps.hull;
      delete c.baseCosts.hull;
      return c;
    });
  return raw;
}

interface KeyCase {
  key: string;
  /** The shipped default — what the seed writes and what a re-paste of it looks like. */
  good: unknown;
  /** A partial row the LOADER accepts (merge-over-defaults keys only). */
  partial?: unknown;
  /** A paste the loader would also refuse — must be rejected at write time. */
  bad: unknown;
}

const CASES: KeyCase[] = [
  // --- loader validates the stored row as-is ------------------------------
  { key: "progression", good: DEFAULT_PROGRESSION_CONFIG, bad: {} },
  {
    key: "npc_tables",
    good: DEFAULT_NPC_TABLES,
    bad: { ...DEFAULT_NPC_TABLES, lootTierMultipliers: [] },
  },
  { key: "bounty_config", good: DEFAULT_BOUNTY_CONFIG, bad: { ...DEFAULT_BOUNTY_CONFIG, postMin: 0 } },
  {
    key: "items",
    good: DEFAULT_ITEMS_CATALOG,
    bad: { ...DEFAULT_ITEMS_CATALOG, items: [{ ...DEFAULT_ITEMS_CATALOG.items[0], price: 0 }] },
  },
  {
    key: "diplomacy",
    good: DEFAULT_DIPLOMACY_CONFIG,
    bad: { ...DEFAULT_DIPLOMACY_CONFIG, pirateBribeCostByTier: [] },
  },
  {
    key: "techhub",
    good: DEFAULT_TECHHUB_CATALOG,
    bad: { ...DEFAULT_TECHHUB_CATALOG, modules: [{ ...DEFAULT_TECHHUB_CATALOG.modules[0], cost: 0 }] },
  },
  {
    key: "ordnance",
    good: DEFAULT_ORDNANCE_CATALOG,
    bad: { ...DEFAULT_ORDNANCE_CATALOG, mineTriggerChance: 0 },
  },
  { key: "limpets", good: DEFAULT_LIMPET_CONFIG, bad: { ...DEFAULT_LIMPET_CONFIG, sweepCost: -1 } },
  {
    key: "roles",
    good: DEFAULT_ROLES_CONFIG,
    bad: { ...DEFAULT_ROLES_CONFIG, trader: { ...DEFAULT_ROLES_CONFIG.trader, thresholds: [1] } },
  },
  { key: "hazard_damage", good: DEFAULT_HAZARD_DAMAGE_CONFIG, bad: { types: {} } },
  {
    key: "defense_contracts",
    good: DEFAULT_DEFENSE_CONTRACT_CONFIG,
    bad: { ...DEFAULT_DEFENSE_CONTRACT_CONFIG, price: 0 },
  },
  { key: "streaks", good: DEFAULT_STREAKS_CONFIG, bad: { ...DEFAULT_STREAKS_CONFIG, graceDays: 99 } },
  {
    key: "event_templates",
    good: DEFAULT_EVENT_TEMPLATE_CATALOG,
    bad: { adhoc: "not-an-array", season: [] },
  },
  {
    key: "smuggling_config",
    good: DEFAULT_SMUGGLING_CONFIG,
    bad: { ...DEFAULT_SMUGGLING_CONFIG, bribeMin: 10_000, bribeMax: 1 },
  },

  // --- loader merges the stored row over defaults, then validates ---------
  { key: "turn_costs", good: DEFAULT_TURN_COSTS_CONFIG, partial: { costs: { move: 2 } }, bad: { maxTurns: 0 } },
  {
    key: "ship_classes",
    good: DEFAULT_SHIP_CATALOG,
    partial: preHullShipCatalog(),
    bad: (() => {
      const broken = structuredClone(DEFAULT_SHIP_CATALOG);
      broken.classes[0]!.baseStats.hull = 0; // spawns pre-destroyed — hull spec §2.1
      return broken;
    })(),
  },
  { key: "capture_config", good: DEFAULT_CAPTURE_CONFIG, partial: {}, bad: { taxSkim: 2 } },
  { key: "planet_config", good: DEFAULT_PLANET_CONFIG, partial: {}, bad: { structureMaxLevel: 0 } },
  {
    key: "meta_social",
    good: DEFAULT_META_SOCIAL_CONFIG,
    partial: {},
    bad: { chat: { burst: { messages: 0 } } },
  },
  { key: "mercenaries", good: DEFAULT_MERCENARIES_CONFIG, partial: {}, bad: { tiers: [] } },
  {
    key: "trader_interactions",
    good: DEFAULT_TRADER_INTERACTIONS_CONFIG,
    partial: {},
    bad: { buyMarkup: 0.5 },
  },
  { key: "intel", good: DEFAULT_INTEL_CONFIG, partial: {}, bad: { informant: { minHours: 0 } } },
  // A faucet may never feed the bond pool (the bank never mints).
  { key: "bank_config", good: DEFAULT_BANK_CONFIG, partial: { bonds: { termHours: 72 } }, bad: { poolFeedBps: { trade_sell: 500 } } },
  // W4 #395/#396: per-season pin; {} = the legacy rules (the live galaxy has no row at all).
  { key: "hull_economy", good: NEXT_SEASON_HULL_ECONOMY_CONFIG, partial: {}, bad: { pvpCreditCapsByTier: [10_000, 5_000] } },
  // #380 defaults-fallback; #381 items merge is covered by the items row above (a pre-tier row still loads).
  { key: "luxury_catalog", good: DEFAULT_LUXURY_CATALOG, partial: {}, bad: { items: { module_slot: { price: 0 } } } },
  { key: "factions", good: DEFAULT_FACTION_CONFIG, partial: {}, bad: { memberAlignment: 0 } },
  { key: "season", good: DEFAULT_SEASON_CONFIG, partial: {}, bad: { warningThresholds: "soon" } },
  {
    key: "season_scoring",
    good: DEFAULT_SEASON_SCORING_CONFIG,
    partial: { dominion: { pointsPerPort: 250 } },
    bad: { dominion: { recentWindowDays: 0 } },
  },
  { key: "signup", good: DEFAULT_SIGNUP_CONFIG, partial: {}, bad: { disposableEmailDomains: "mailinator.com" } },
  {
    key: "goals",
    good: DEFAULT_GOALS_CATALOG,
    partial: { goals: DEFAULT_GOALS_CATALOG.goals }, // pre-epic stored shape — epicGoals backfills
    bad: { goals: "none" },
  },
  {
    key: "corp_alignment",
    good: DEFAULT_CORP_ALIGNMENT_CONFIG,
    partial: { enabled: true }, // the documented adoption paste
    bad: { driftGraceTicks: 0 },
  },

  // --- market catalog quartet (validated jointly at load) ------------------
  {
    key: "commodities",
    good: DEFAULT_MARKET_CATALOG.commodities,
    bad: [{ key: "fuel", name: "Fuel", volumePerUnit: 0, tags: [] }],
  },
  {
    key: "port_archetypes",
    good: DEFAULT_MARKET_CATALOG.archetypes,
    bad: (() => {
      const broken = structuredClone(DEFAULT_MARKET_CATALOG.archetypes);
      broken[0]!.restockRatePerTick = 0;
      return broken;
    })(),
  },
  { key: "market_tuning", good: DEFAULT_MARKET_CATALOG.tuning, bad: { ...DEFAULT_MARKET_CATALOG.tuning, swingMax: 1.5 } },
  { key: "tax_tables", good: DEFAULT_MARKET_CATALOG.taxTable, bad: ["standard", 0.05] },

  // --- contraband (economy check is cross-key; structural subset here) -----
  { key: "contraband", good: DEFAULT_CONTRABAND_CATALOG, bad: { rows: [{ key: "hot_goods" }] } },
];

describe("validateConfigForWrite — every registered key", () => {
  it("covers every case key in the registry (and nothing is silently missing)", () => {
    for (const { key } of CASES) {
      expect(VALIDATED_CONFIG_KEYS, `${key} should be registered`).toContain(key);
    }
  });

  for (const { key, good, partial, bad } of CASES) {
    describe(key, () => {
      it("accepts the shipped default", () => {
        expect(validateConfigForWrite(key, good)).toEqual([]);
      });
      if (partial !== undefined) {
        it("accepts a partial row the loader accepts (merge-over-defaults)", () => {
          expect(validateConfigForWrite(key, partial)).toEqual([]);
        });
      }
      it("rejects a clearly-broken paste", () => {
        expect(validateConfigForWrite(key, bad).length).toBeGreaterThan(0);
      });
      it("rejects a non-object/array garbage blob without throwing", () => {
        expect(validateConfigForWrite(key, 42).length).toBeGreaterThan(0);
      });
    });
  }
});

describe("validateConfigForWrite — deliberate non-registration", () => {
  it("unregistered keys still write freely (never-throw loaders have no delayed fuse)", () => {
    // maintenance/client_gate/push normalize on load and never throw; a
    // write-time check would be stricter than the load path by definition.
    for (const key of ["maintenance", "client_gate", "push", "brand_new_key"]) {
      expect(VALIDATED_CONFIG_KEYS).not.toContain(key);
      expect(validateConfigForWrite(key, { anything: "goes" })).toEqual([]);
    }
  });
});

describe("port_archetypes cross-shape rule", () => {
  it("rejects archetypes with differing commodity key sets (unloadable against ANY commodities row)", () => {
    const [a, b] = structuredClone([DEFAULT_MARKET_CATALOG.archetypes[0]!, DEFAULT_MARKET_CATALOG.archetypes[1]!]);
    delete (b as { commodities: Record<string, unknown> }).commodities.fuel;
    expect(validateConfigForWrite("port_archetypes", [a, b]).length).toBeGreaterThan(0);
  });
});
