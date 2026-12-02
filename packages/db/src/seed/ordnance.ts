/** Seed the ordnance catalog (conflict spec §4). Idempotent; version-bumps when shipped defaults change. */
import { validateOrdnanceCatalog, DEFAULT_ORDNANCE_CATALOG } from "@bbs/domain";
import { upsertSeedRow } from "./evolve.js";
import type { Db } from "../client.js";

export async function seedOrdnanceCatalog(db: Db, updatedBy = "seed"): Promise<void> {
  const errors = validateOrdnanceCatalog(DEFAULT_ORDNANCE_CATALOG);
  if (errors.length > 0) throw new Error(`default ordnance catalog invalid:\n${errors.join("\n")}`);
  await upsertSeedRow(db, {
    key: "ordnance",
    value: DEFAULT_ORDNANCE_CATALOG,
    updatedBy,
    changeNote: "mines bite (#370: trigger cap scales with the stack + T1 survival floor) + Patrol-line sweep knobs (#371)",
  });
}
