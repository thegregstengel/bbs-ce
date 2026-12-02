/** Seed the limpet tracker config. Idempotent; version-bumps when shipped defaults change. */
import { DEFAULT_LIMPET_CONFIG, validateLimpetConfig } from "@bbs/domain";
import { upsertSeedRow } from "./evolve.js";
import type { Db } from "../client.js";

export async function seedLimpetConfig(db: Db, updatedBy = "seed"): Promise<void> {
  const errors = validateLimpetConfig(DEFAULT_LIMPET_CONFIG);
  if (errors.length > 0) throw new Error(`default limpet config invalid:\n${errors.join("\n")}`);
  await upsertSeedRow(db, {
    key: "limpets",
    value: DEFAULT_LIMPET_CONFIG,
    updatedBy,
    changeNote: "limpet trackers launch config (plant 4k / cap 10 / 48h attach expiry / 10k sweep)",
  });
}
