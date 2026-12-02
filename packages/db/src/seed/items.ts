/**
 * Seed the items catalog into game_config. Seed-evolution semantics (like the
 * market/ship catalogs): shipped-default changes version-bump the GLOBAL row
 * so live databases pick up new items (mining_workers, service moves) without
 * manual surgery; admin tuning belongs in galaxy-scope overrides.
 */
import { validateItemsCatalog, DEFAULT_ITEMS_CATALOG } from "@bbs/domain";
import { upsertSeedRow } from "./evolve.js";
import type { Db } from "../client.js";

export async function seedItemsCatalog(db: Db, updatedBy = "seed"): Promise<void> {
  const errors = validateItemsCatalog(DEFAULT_ITEMS_CATALOG);
  if (errors.length > 0) throw new Error(`default items catalog invalid:\n${errors.join("\n")}`);
  await upsertSeedRow(db, {
    key: "items",
    value: DEFAULT_ITEMS_CATALOG,
    updatedBy,
    changeNote: "items catalog defaults",
  });
}
