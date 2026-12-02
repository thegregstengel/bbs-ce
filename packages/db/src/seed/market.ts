/**
 * Seed the market catalog (spec §8) into game_config as global rows.
 * Seed-evolution semantics: global rows track shipped defaults with
 * version history; admin tuning lives in galaxy-scope overrides.
 */
import { validateMarketCatalog, DEFAULT_MARKET_CATALOG } from "@bbs/domain";
import { upsertSeedRow } from "./evolve.js";
import type { Db } from "../client.js";

export async function seedMarketConfig(db: Db, updatedBy = "seed"): Promise<void> {
  const errors = validateMarketCatalog(DEFAULT_MARKET_CATALOG);
  if (errors.length > 0) throw new Error(`default market catalog invalid:\n${errors.join("\n")}`);

  const rows = [
    { key: "commodities", value: DEFAULT_MARKET_CATALOG.commodities },
    { key: "port_archetypes", value: DEFAULT_MARKET_CATALOG.archetypes },
    { key: "tax_tables", value: DEFAULT_MARKET_CATALOG.taxTable },
    { key: "market_tuning", value: DEFAULT_MARKET_CATALOG.tuning },
  ];
  for (const row of rows) {
    await upsertSeedRow(db, { key: row.key, value: row.value, updatedBy, changeNote: "market catalog defaults" });
  }
}
