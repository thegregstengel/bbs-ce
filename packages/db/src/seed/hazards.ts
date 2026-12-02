/** Seed the hazard entry-damage table (v1 hazardEffects numbers) into game_config. Idempotent. */
import { validateHazardDamageConfig, DEFAULT_HAZARD_DAMAGE_CONFIG } from "@bbs/domain";
import { gameConfig } from "../schema/platform.js";
import type { Db } from "../client.js";

export async function seedHazardConfig(db: Db, updatedBy = "seed"): Promise<void> {
  const errors = validateHazardDamageConfig(DEFAULT_HAZARD_DAMAGE_CONFIG);
  if (errors.length > 0) throw new Error(`default hazard damage config invalid:\n${errors.join("\n")}`);
  await db
    .insert(gameConfig)
    .values({
      scope: "global",
      key: "hazard_damage",
      value: DEFAULT_HAZARD_DAMAGE_CONFIG,
      updatedBy,
      changeNote: "v1-matched hazard entry damage (legacy nav/hazardEffects.ts)",
    })
    .onConflictDoNothing();
}
