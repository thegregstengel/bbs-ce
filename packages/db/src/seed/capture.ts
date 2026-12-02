/**
 * Seed the capture config (conflict spec §3) into game_config.
 * Seed-evolution semantics: the global row tracks shipped defaults with
 * version history; admin tuning lives in galaxy-scope overrides.
 */
import { validateCaptureConfig, DEFAULT_CAPTURE_CONFIG } from "@bbs/domain";
import { upsertSeedRow } from "./evolve.js";
import type { Db } from "../client.js";

export async function seedCaptureConfig(db: Db, updatedBy = "seed"): Promise<void> {
  const errors = validateCaptureConfig(DEFAULT_CAPTURE_CONFIG);
  if (errors.length > 0) throw new Error(`default capture config invalid:\n${errors.join("\n")}`);
  await upsertSeedRow(db, {
    key: "capture_config",
    value: DEFAULT_CAPTURE_CONFIG,
    updatedBy,
    changeNote: "conflict spec v1.0 §3 values + territory-v2 protected starports",
  });
}
