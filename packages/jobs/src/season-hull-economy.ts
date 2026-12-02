/**
 * Pin a season's hull economy rules (#395 PvP loot caps, #396 trade-in rung
 * refund) to the SEASON, at creation — the pinSeasonProgression pattern.
 *
 * Next-season rule (pinned at creation): a galaxy without a `galaxy:<id>`
 * hull_economy row resolves to legacy (getHullEconomyConfig). Every season
 * created gets NEXT_SEASON_HULL_ECONOMY_CONFIG with any operator-set global
 * row layered over it (the operator's dials win, exactly as progression
 * isolates seasons in flight: once a galaxy owns its row, a later global edit
 * cannot reach it.
 */
import { NEXT_SEASON_HULL_ECONOMY_CONFIG, validateHullEconomyConfig, type HullEconomyConfig } from "@bbs/domain";
import { and, eq } from "drizzle-orm";
import { gameConfig, type Db } from "@bbs/db";
import { ConfigError, HULL_ECONOMY_CONFIG_KEY, setGameConfig } from "./config.js";
import { galaxyScope } from "./season-progression.js";

export async function pinSeasonHullEconomy(
  db: Db,
  input: { galaxyId: string; updatedBy: string }
): Promise<HullEconomyConfig> {
  const [global] = await db
    .select({ value: gameConfig.value })
    .from(gameConfig)
    .where(and(eq(gameConfig.scope, "global"), eq(gameConfig.key, HULL_ECONOMY_CONFIG_KEY), eq(gameConfig.active, true)))
    .limit(1);
  const config: HullEconomyConfig = {
    ...NEXT_SEASON_HULL_ECONOMY_CONFIG,
    ...((global?.value as Partial<HullEconomyConfig> | undefined) ?? {}),
  };
  const errors = validateHullEconomyConfig(config);
  if (errors.length > 0) {
    throw new ConfigError(`derived hull_economy config for ${input.galaxyId} is invalid:\n${errors.join("\n")}`);
  }
  await setGameConfig(db, {
    scope: galaxyScope(input.galaxyId),
    key: HULL_ECONOMY_CONFIG_KEY,
    value: config,
    updatedBy: input.updatedBy,
    changeNote: "season hull economy pinned at creation (#395 PvP loot caps, #396 trade-in rung refund)",
  });
  return config;
}
