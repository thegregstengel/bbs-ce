/** Seed the ship catalog (ship_classes) into game_config. Idempotent — existing rows win. */
import { validateShipCatalog, DEFAULT_SHIP_CATALOG } from "@bbs/domain";
import { upsertSeedRow } from "./evolve.js";
import type { Db } from "../client.js";

export async function seedShipCatalog(db: Db, updatedBy = "seed"): Promise<void> {
  const errors = validateShipCatalog(DEFAULT_SHIP_CATALOG);
  if (errors.length > 0) throw new Error(`default ship catalog invalid:\n${errors.join("\n")}`);
  await upsertSeedRow(db, {
    key: "ship_classes",
    value: DEFAULT_SHIP_CATALOG,
    updatedBy,
    changeNote: "ship catalog defaults",
  });
}
