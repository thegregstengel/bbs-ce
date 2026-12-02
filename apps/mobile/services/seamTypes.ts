/**
 * Shapes the platform seam hands to the screens.
 *
 * These interfaces used to live beside the Firebase callables that produced
 * them (services/cloudFunctions.ts, services/enhancedSeasonFunctionsV2.ts).
 * Phase 5b deleted those files — the callables' GCP project is gone — but the
 * shapes survive: services/actions.ts and services/screenData.ts still adapt
 * the tRPC responses onto them, and the screens still consume them. This is
 * THE one copy; nothing here talks to a backend.
 */
import type { PrestigeResult } from "../src/constants/prestigeTiers";

/** A pending/ambushing NPC contact — the encounter modals branch on `type`. */
export interface NPCEncounterData {
  npcId: string;
  type: "PIRATE" | "TRADER" | "PATROL";
  name: string;
  classKey: string;
  alignment: "federation" | "pirate" | "neutral";
  tier: number;
  stats: {
    fighters: number;
    shields: number;
    torpedoes: number;
  };
  region: string;
  autoAggressive?: boolean;
}

/** A player's favorite flag + short note for one sector. */
export interface SectorNote {
  sectorId: string;
  favorite: boolean;
  note: string;
  /** The captain's free-text category for a starred sector (#416), null when untagged. */
  tag?: string | null;
  galaxyId: string;
  /** Sector last-visit time — sector notes carry no edit timestamp of their own. */
  lastVisitedAt: string | null;
}

export type DeployableType =
  | "fighters"
  | "mines"
  | "sentry_drones"
  | "turrets"
  | "sensor_buoys"
  | "cloak_fields"
  | "planet_fighters";

export interface BountyItem {
  id: string;
  targetId: string;
  targetName: string;
  posterName: string;
  amount: number;
  postedAt: number | null;
  expiresAt: number | null;
  isMyBounty: boolean;
  isOnMe: boolean;
  source?: "player" | "faction" | "federation" | "pirate_syndicate";
  faction?: "federation" | "pirate";
  difficulty?: "easy" | "medium" | "hard" | "extreme";
  reputationReward?: number;
  alignmentShift?: number;
  lastSeenSector?: string | null;
  /** #373: age-bucketed sighting; sectorNumber null = the trail ends on a planet you haven't found. */
  lastSeen?: { sectorNumber: number | null; age: string } | null;
  /** #500: seen within the last hour — the sector publishes once the sighting is an hour old. */
  seenRecently?: boolean;
  factionKills?: number | null;
}

export interface BountyClaimItem {
  id: string;
  faction: string;
  amount: number;
  targetName: string;
  createdAt: number | null;
}

export interface PlayerSearchResult {
  playerId: string;
  displayName: string;
  level: number;
}

/** One row in the season browser. */
export interface AvailableSeasonInfo {
  id: string;
  name: string;
  description?: string;
  status: "upcoming" | "active" | "ending" | "ended" | "archived" | "creating" | "failed";
  currentPlayers: number;
  maxPlayers: number;
  startDate: any;
  endDate: any;
  archetype: string;
  size: number;
  pvpEnabled: boolean;
  features: string[];
  canJoin: boolean;
  blocked: boolean;
  reason?: string;
}

/** Story-framed narrative block for the season recap (#1254). */
export interface SeasonNarrative {
  headline: string;
  subtitle: string;
  beats: string[];
  factionOutcome?: string;
}

/** A persistent endgame award granted to a season winner (#1256). */
export interface SeasonAward {
  id: string;
  seasonId: string;
  seasonName: string;
  category: string;
  label: string;
  icon: string;
  tier: "gold" | "silver" | "bronze" | "category" | "corp";
  value: number;
  awardedAt: number;
}

/** Season recap data (getSeasonRecapAnywhere). */
export interface SeasonRecapData {
  seasonId: string;
  seasonName: string;
  status: string;
  summary: {
    leaderboard: Array<{
      rank: number;
      playerId: string;
      name: string;
      credits: number;
      xp: number;
      kills: number;
      deaths: number;
      planetsOwned: number;
      missionsCompleted: number;
      sectorsVisited: number;
    }>;
    winners: Record<string, { playerId: string; name: string; value: number } | null>;
    totals: Record<string, number>;
    durationDays: number;
    narrative?: SeasonNarrative | null;
  } | null;
  playerStats: Record<string, number> | null;
  playerRank: number | null;
  isWinner: boolean;
  isTopThree: boolean;
  playerAwards?: SeasonAward[];
  // #1255 cosmetic cross-season prestige tier + lifetime titles (display only).
  prestige?: PrestigeResult;
}
