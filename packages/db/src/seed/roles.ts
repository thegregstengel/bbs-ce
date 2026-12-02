/** Seed the roles config (meta-social spec §6). Idempotent; version-bumps when shipped defaults change. */
import { DEFAULT_ROLES_CONFIG, validateRolesConfig } from "@bbs/domain";
import { upsertSeedRow } from "./evolve.js";
import type { Db } from "../client.js";

export async function seedRolesConfig(db: Db, updatedBy = "seed"): Promise<void> {
  const errors = validateRolesConfig(DEFAULT_ROLES_CONFIG);
  if (errors.length > 0) throw new Error(`default roles config invalid:\n${errors.join("\n")}`);
  await upsertSeedRow(db, {
    key: "roles",
    value: DEFAULT_ROLES_CONFIG,
    updatedBy,
    changeNote: "meta-social spec §6: derived role thresholds + perk rates (smuggler keyed to contraband volume)",
  });
}
