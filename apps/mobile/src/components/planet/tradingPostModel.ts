import { isPg } from '../../../services/backend';
import type { PlanetData } from './types';

export interface TradingPostLevelCfg {
  level: number;
  buildCost: number;
  xpRequired: number;
  stockCap: number | null;
  discountPct: number;
  unitsPerTick?: number;
}

/**
 * Trading Post derived values (3.0 E4). #1125: the TP level table is
 * backend-sourced (planetGetInfo → tradingPostLevels), no longer a client
 * mirror. pg rows derive from the wire tradingPostRules (stockCap null — pg
 * stock is uncapped, throughput is per-tick). One place computes what the
 * build / stock / till / upgrade / rob panels all read.
 */
export function tradingPostModel(planet: PlanetData, profile: { credits?: number; bankCredits?: number; xp?: number } | null | undefined, isPlanetOwner: boolean) {
  const pg = isPg();
  const levels = ((planet as any)?.tradingPostLevels ?? []) as TradingPostLevelCfg[];
  const rules = planet.tradingPostRules ?? null;
  const maxLevel = rules?.maxLevel ?? 5;
  const buildCost = levels.find((l) => l.level === 1)?.buildCost ?? rules?.buildCost ?? 100_000;
  const discountLabel = rules ? `${Math.round((1 - rules.priceFactor) * 100)}%` : '50%';
  // pg trading post ops (build/refill/upgrade/collect) are OWNER-only
  // server-side — corp officers get the read-only view (#1083 pattern).
  const canManage = pg ? isPlanetOwner : !!planet.canManage;
  const hasPost = !!planet.tradingPostId;
  const level = planet.tradingPostLevel ?? 0;
  const warehouseLevel = planet.structures.warehouse ?? 0;
  const credits = profile?.credits || 0;
  const bank = profile?.bankCredits || 0;
  const xp = profile?.xp || 0;
  // pg spends the WALLET only and has no warehouse gate; legacy kept both.
  const spendable = pg ? credits : credits + bank;
  const canBuild = pg ? spendable >= buildCost : warehouseLevel >= 2 && spendable >= buildCost;
  const currentCfg = levels.find((l) => l.level === level);
  const nextCfg = levels.find((l) => l.level === level + 1);
  const canUpgrade = hasPost && level < maxLevel && nextCfg ? spendable >= nextCfg.buildCost && xp >= nextCfg.xpRequired : false;
  const tillCredits = planet.tradingPostAccrued ?? null;
  return { pg, levels, rules, maxLevel, buildCost, discountLabel, canManage, hasPost, level, warehouseLevel, credits, bank, xp, spendable, canBuild, currentCfg, nextCfg, canUpgrade, tillCredits };
}

export type TradingPostModel = ReturnType<typeof tradingPostModel>;
