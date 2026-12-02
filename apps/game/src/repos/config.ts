/** Config loaders moved to @bbs/jobs (worker + game share them). Re-exported for compatibility. */
import { chatConfig, chatWithSeasonGate, type ChatConfig, type MetaSocialConfig } from "@bbs/domain";
import { getMetaSocialConfig as loadMetaSocial, getProgressionConfig as loadProgression } from "@bbs/jobs";
import type { Db } from "@bbs/db";
export {
  ConfigError,
  clearConfigCache,
  getBountyConfig,
  getCaptureConfig,
  getCorpAlignmentConfig,
  getDefenseContractConfig,
  getDiplomacyConfig,
  getFactionConfig,
  getItemsCatalog,
  getLuxuryCatalog,
  getSmugglingConfig,
  getGoalsCatalog,
  getHazardConfig,
  getLimpetConfig,
  getStreaksConfig,
  getTechhubCatalog,
  setGameConfig,
  getMarketCatalog,
  getMercenariesConfig,
  getHullEconomyConfig,
  getTraderInteractionsConfig,
  getIntelConfig,
  getMetaSocialConfig,
  getNpcTables,
  getOrdnanceCatalog,
  getPlanetConfig,
  getProgressionConfig,
  getRolesConfig,
  getShipCatalog,
  getSignupConfig,
  getSeasonScoringConfig,
  getTurnCosts,
  // THE season XP dial (galaxies.config.xpMultiplier) — one accessor, was
  // hand-inlined at eight sites and missed at two faucets entirely.
  getXpMultiplier,
  setGalaxyXpMultiplier,
  // Platform safety rails (#16 maintenance, #17 client gate) — global scope,
  // fail-open accessors shared by playerProcedure/adminProcedure and player.me.
  getPlatformConfig,
  getMaintenanceConfig,
  getClientGateConfig,
  MAINTENANCE_CONFIG_KEY,
  CLIENT_GATE_CONFIG_KEY,
  type PlatformConfig,
  // Outbound push (#42/#43) — global scope, disarmed-by-default accessor.
  getPushConfig,
} from "@bbs/jobs";

/**
 * THE chat block for a galaxy: meta_social's chat config with the season's
 * pinned post gate laid over it (#385 — seasons created from W4 on pin
 * `action:chat_post`; absent = meta_social's minLevelToPost). Pass `meta`
 * when the caller already loaded it.
 */
export async function getSeasonChatConfig(db: Db, galaxyId: string, meta?: MetaSocialConfig): Promise<ChatConfig> {
  const [m, progression] = await Promise.all([meta ?? loadMetaSocial(db, galaxyId), loadProgression(db, galaxyId)]);
  return chatWithSeasonGate(chatConfig(m), progression);
}
