/**
 * Captain identity on the wire (W1b #346/#347/#348): rank title on the
 * alignment track, milestone badges, Legend past the cap. All derivation is
 * domain (ranks.ts); this file only resolves the galaxy's config and shapes
 * the contracts `captainIdentity` object.
 *
 * COSMETIC surface → FAIL-OPEN config: a missing/broken progression or
 * factions row must never 500 a leaderboard or a profile over a title, so
 * either read falls back to the shipped defaults.
 */
import type { Db } from "@bbs/db";
import type { CaptainIdentityWire } from "@bbs/contracts";
import {
  DEFAULT_FACTION_CONFIG,
  DEFAULT_PROGRESSION_CONFIG,
  captainIdentity,
  nextMilestone,
  type FactionConfig,
  type ProgressionConfig,
} from "@bbs/domain";
import { getFactionConfig, getProgressionConfig } from "./config.js";

export interface IdentityConfig {
  progression: ProgressionConfig;
  factions: FactionConfig;
}

export async function getIdentityConfig(db: Db, galaxyId: string): Promise<IdentityConfig> {
  const [progression, factions] = await Promise.all([
    getProgressionConfig(db, galaxyId).catch(() => DEFAULT_PROGRESSION_CONFIG),
    getFactionConfig(db, galaxyId).catch(() => DEFAULT_FACTION_CONFIG),
  ]);
  return { progression, factions };
}

/** The wire identity for one captain. `withNextMilestone` is for the captain's OWN view. */
export function toIdentityWire(
  captain: { level: number; xp: number; alignment: number },
  config: IdentityConfig,
  opts: { withNextMilestone?: boolean } = {}
): CaptainIdentityWire {
  const identity = captainIdentity(captain, config);
  return {
    rankTitle: identity.rankTitle,
    rankTrack: identity.rankTrack,
    paragon: identity.paragon,
    badges: identity.badges,
    ...(opts.withNextMilestone
      ? { nextMilestone: nextMilestone(captain.level, config.progression.gates, identity.rankTrack) }
      : {}),
  };
}
