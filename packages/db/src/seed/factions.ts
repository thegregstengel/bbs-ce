/** Seed the faction config (factions spec v1.0). Idempotent; version-bumps when shipped defaults change. */
import { DEFAULT_FACTION_CONFIG, validateFactionConfig } from "@bbs/domain";
import { upsertSeedRow } from "./evolve.js";
import type { Db } from "../client.js";

export async function seedFactionConfig(db: Db, updatedBy = "seed"): Promise<void> {
  const errors = validateFactionConfig(DEFAULT_FACTION_CONFIG);
  if (errors.length > 0) throw new Error(`default faction config invalid:\n${errors.join("\n")}`);
  await upsertSeedRow(db, {
    key: "factions",
    value: DEFAULT_FACTION_CONFIG,
    updatedBy,
    changeNote: "factions module: price bands, docking threshold, rank ladders, standing rewards/losses, war weights",
  });
}
