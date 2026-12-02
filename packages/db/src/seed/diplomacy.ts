/** Seed the diplomacy config. Idempotent. */
import { DEFAULT_DIPLOMACY_CONFIG, validateDiplomacyConfig } from "@bbs/domain";
import { gameConfig } from "../schema/platform.js";
import type { Db } from "../client.js";

export async function seedDiplomacyConfig(db: Db, updatedBy = "seed"): Promise<void> {
  const errors = validateDiplomacyConfig(DEFAULT_DIPLOMACY_CONFIG);
  if (errors.length > 0) throw new Error(`default diplomacy config invalid:\n${errors.join("\n")}`);
  await db
    .insert(gameConfig)
    .values({ scope: "global", key: "diplomacy", value: DEFAULT_DIPLOMACY_CONFIG, updatedBy, changeNote: "NPC diplomacy launch values (v1 interactV1)" })
    .onConflictDoNothing();
}
