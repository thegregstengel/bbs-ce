/**
 * Seed evolution — GLOBAL config rows are seed-owned: when shipped defaults
 * change, the global row version-bumps (history kept). Admin tuning belongs
 * in galaxy-scope overrides, which this never touches. Key-order-insensitive
 * compare (jsonb reorders); race-tolerant (parallel seeders: one wins).
 */
import { and, eq } from "drizzle-orm";
import { gameConfig } from "../schema/platform.js";
import type { Db } from "../client.js";

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_k, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : v
  );

export async function upsertSeedRow(
  db: Db,
  input: { key: string; value: unknown; updatedBy: string; changeNote: string }
): Promise<void> {
  const [current] = await db
    .select()
    .from(gameConfig)
    .where(and(eq(gameConfig.scope, "global"), eq(gameConfig.key, input.key), eq(gameConfig.active, true)))
    .limit(1);
  if (current && canonical(current.value) !== canonical(input.value)) {
    try {
      await db.transaction(async (tx) => {
        await tx.update(gameConfig).set({ active: false }).where(eq(gameConfig.id, current.id));
        await tx.insert(gameConfig).values({
          scope: "global",
          key: input.key,
          version: current.version + 1,
          value: input.value,
          updatedBy: input.updatedBy,
          changeNote: `seed evolution: ${input.changeNote}`,
        });
      });
    } catch {
      // parallel seeder won the race
    }
    return;
  }
  await db
    .insert(gameConfig)
    .values({ scope: "global", key: input.key, value: input.value, updatedBy: input.updatedBy, changeNote: input.changeNote })
    .onConflictDoNothing();
}
