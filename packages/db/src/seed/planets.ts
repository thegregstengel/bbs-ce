/** Seed the planet config into game_config. Idempotent. */
import { validatePlanetConfig, DEFAULT_PLANET_CONFIG } from "@bbs/domain";
import { gameConfig } from "../schema/platform.js";
import type { Db } from "../client.js";

export async function seedPlanetConfig(db: Db, updatedBy = "seed"): Promise<void> {
  const errors = validatePlanetConfig(DEFAULT_PLANET_CONFIG);
  if (errors.length > 0) throw new Error(`default planet config invalid:\n${errors.join("\n")}`);
  await db
    .insert(gameConfig)
    .values({
      scope: "global",
      key: "planet_config",
      value: DEFAULT_PLANET_CONFIG,
      updatedBy,
      changeNote: "v1 planetEconomy port (150k claim, 6 structures, 2.5x rates)",
    })
    .onConflictDoNothing();
}
