/** Seed contraband catalog + smuggling config. Validates §7.1 against the market defaults. */
import {
  DEFAULT_CONTRABAND_CATALOG,
  DEFAULT_MARKET_CATALOG,
  DEFAULT_SMUGGLING_CONFIG,
  validateSmugglingConfig,
  validateSmugglingEconomy,
} from "@bbs/domain";
import { gameConfig } from "../schema/platform.js";
import type { Db } from "../client.js";

export async function seedSmugglingConfig(db: Db, updatedBy = "seed"): Promise<void> {
  const errors = [
    ...validateSmugglingConfig(DEFAULT_SMUGGLING_CONFIG),
    ...validateSmugglingEconomy(DEFAULT_CONTRABAND_CATALOG, DEFAULT_SMUGGLING_CONFIG, DEFAULT_MARKET_CATALOG),
  ];
  if (errors.length > 0) throw new Error(`default smuggling config invalid:\n${errors.join("\n")}`);
  await db
    .insert(gameConfig)
    .values([
      { scope: "global", key: "contraband", value: DEFAULT_CONTRABAND_CATALOG, updatedBy, changeNote: "smuggling spec v1.0 catalog" },
      { scope: "global", key: "smuggling_config", value: DEFAULT_SMUGGLING_CONFIG, updatedBy, changeNote: "smuggling spec v1.0 defaults" },
    ])
    .onConflictDoNothing();
}
