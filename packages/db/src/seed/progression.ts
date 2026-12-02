/** Seed the progression config (spec v1.0 §4 ladder + §5 turn costs). Idempotent. */
import {
  DEFAULT_PROGRESSION_CONFIG,
  DEFAULT_TURN_COSTS_CONFIG,
  validateProgressionConfigForWrite,
  validateTurnCostsConfig,
} from "@bbs/domain";
import { gameConfig } from "../schema/platform.js";
import type { Db } from "../client.js";

export async function seedProgressionConfig(db: Db, updatedBy = "seed"): Promise<void> {
  const errors = validateProgressionConfigForWrite(DEFAULT_PROGRESSION_CONFIG);
  if (errors.length > 0) throw new Error(`default progression config invalid:\n${errors.join("\n")}`);
  const turnErrors = validateTurnCostsConfig(DEFAULT_TURN_COSTS_CONFIG);
  if (turnErrors.length > 0) throw new Error(`default turn_costs config invalid:\n${turnErrors.join("\n")}`);
  await db
    .insert(gameConfig)
    .values({ scope: "global", key: "progression", value: DEFAULT_PROGRESSION_CONFIG, updatedBy, changeNote: "progression spec v1.0 ladder" })
    .onConflictDoNothing();
  await db
    .insert(gameConfig)
    .values({ scope: "global", key: "turn_costs", value: DEFAULT_TURN_COSTS_CONFIG, updatedBy, changeNote: "progression spec §5 turn-cost catalog (leg 4)" })
    .onConflictDoNothing();
}
