/** Seed the bounty config (conflict spec §7) into game_config. Idempotent. */
import { validateBountyConfig, DEFAULT_BOUNTY_CONFIG } from "@bbs/domain";
import { gameConfig } from "../schema/platform.js";
import type { Db } from "../client.js";

export async function seedBountyConfig(db: Db, updatedBy = "seed"): Promise<void> {
  const errors = validateBountyConfig(DEFAULT_BOUNTY_CONFIG);
  if (errors.length > 0) throw new Error(`default bounty config invalid:\n${errors.join("\n")}`);
  await db
    .insert(gameConfig)
    .values({
      scope: "global",
      key: "bounty_config",
      value: DEFAULT_BOUNTY_CONFIG,
      updatedBy,
      changeNote: "conflict spec v1.0 §7 launch values",
    })
    .onConflictDoNothing();
}
