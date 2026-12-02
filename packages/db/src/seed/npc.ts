/** Seed the NPC encounter tables (conflict spec §6) into game_config. Idempotent. */
import { validateNpcTables, DEFAULT_NPC_TABLES } from "@bbs/domain";
import { gameConfig } from "../schema/platform.js";
import type { Db } from "../client.js";

export async function seedNpcTables(db: Db, updatedBy = "seed"): Promise<void> {
  const errors = validateNpcTables(DEFAULT_NPC_TABLES);
  if (errors.length > 0) throw new Error(`default npc tables invalid:\n${errors.join("\n")}`);
  await db
    .insert(gameConfig)
    .values({
      scope: "global",
      key: "npc_tables",
      value: DEFAULT_NPC_TABLES,
      updatedBy,
      changeNote: "conflict spec v1.0 §6 launch tables",
    })
    .onConflictDoNothing();
}
