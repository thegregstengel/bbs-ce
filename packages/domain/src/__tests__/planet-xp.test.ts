/**
 * Planet XP formula (#585) — starbase + trading post share structureBuildXp
 * with the classic six; weights live on DEFAULT_PLANET_XP_CONFIG.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PLANET_CONFIG,
  DEFAULT_PLANET_XP_CONFIG,
  planetXpConfig,
  structureBuildXp,
} from "../planets.js";

describe("structureBuildXp — classic + capstones (#585)", () => {
  it("pays the documented defaults for warehouse, citadel, starbase, trading_post", () => {
    expect(structureBuildXp(DEFAULT_PLANET_CONFIG, "warehouse", 1)).toBe(60);
    expect(structureBuildXp(DEFAULT_PLANET_CONFIG, "citadel", 5)).toBe(900);
    expect(structureBuildXp(DEFAULT_PLANET_CONFIG, "starbase", 1)).toBe(1_500);
    expect(structureBuildXp(DEFAULT_PLANET_CONFIG, "trading_post", 1)).toBe(120);
    expect(structureBuildXp(DEFAULT_PLANET_CONFIG, "trading_post", 2)).toBe(240);
    expect(structureBuildXp(DEFAULT_PLANET_CONFIG, "trading_post", 3)).toBe(360);
  });

  it("layers default starbase/trading_post weights under a partial stored xp block", () => {
    const stored = { ...DEFAULT_PLANET_CONFIG, xp: { structureBaseXp: 60, structureWeights: { citadel: 3 } } };
    const xp = planetXpConfig(stored);
    expect(xp.structureWeights.starbase).toBe(DEFAULT_PLANET_XP_CONFIG.structureWeights.starbase);
    expect(xp.structureWeights.trading_post).toBe(DEFAULT_PLANET_XP_CONFIG.structureWeights.trading_post);
    expect(structureBuildXp(stored, "starbase", 1)).toBe(1_500);
    expect(structureBuildXp(stored, "trading_post", 2)).toBe(240);
  });
});
