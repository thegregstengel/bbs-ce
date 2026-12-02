/** Seed the tech hub catalog. Idempotent; version-bumps when shipped defaults change. */
import { DEFAULT_TECHHUB_CATALOG, validateTechhubCatalog } from "@bbs/domain";
import { upsertSeedRow } from "./evolve.js";
import type { Db } from "../client.js";

export async function seedTechhubCatalog(db: Db, updatedBy = "seed"): Promise<void> {
  const errors = validateTechhubCatalog(DEFAULT_TECHHUB_CATALOG);
  if (errors.length > 0) throw new Error(`default techhub catalog invalid:\n${errors.join("\n")}`);
  await upsertSeedRow(db, {
    key: "techhub",
    value: DEFAULT_TECHHUB_CATALOG,
    updatedBy,
    changeNote: "tech hub modules (v1 restore: compressors/booster/combat AI/warp optimizer/sensors — all wired)",
  });
}
