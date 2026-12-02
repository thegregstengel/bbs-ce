/** #364 lawful port stake — pure rules. */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_CAPTURE_CONFIG as C,
  PORT_TICKS_PER_DAY,
  isPirateSideAct,
  portLevyPerTick,
  portStakeBlock,
  portStakeDividend,
  portStakePrice,
  splitPortLevy,
  stakesSurvive,
  validateCaptureConfig,
} from "../index.js";

const ok = { playerSide: "federation" as const, archetype: "standard", pirateHeld: false, alreadyStaked: false, portStakes: 0, playerStakes: 0 };

describe("stake price + dividend", () => {
  it("price is 5% of stock with a floor; a 7M port pays 1.4k/tick, 8.4k/day", () => {
    expect(portStakePrice(C, 7_000_000)).toBe(350_000);
    expect(portStakePrice(C, 10_000)).toBe(C.stakePriceFloor);
    const levy = portLevyPerTick(C, 7_000_000);
    expect(portStakeDividend(levy, C.stakeLevyShare)).toBe(1_400);
    expect(PORT_TICKS_PER_DAY).toBe(6);
  });

  it("splitPortLevy never pays out more than the levy", () => {
    for (const levy of [0, 1, 9, 14_000, 123_457]) {
      for (const shares of [[], [0.1], [0.1, 0.1, 0.1, 0.1], [0.6, 0.6], [1, 1]]) {
        const s = splitPortLevy(levy, shares);
        const paid = s.dividends.reduce((a, b) => a + b, 0);
        expect(paid + s.holder).toBe(levy);
        expect(s.holder).toBeGreaterThanOrEqual(0);
        expect(s.dividends.every((d) => d >= 0)).toBe(true);
      }
    }
    expect(splitPortLevy(14_000, [0.1, 0.1])).toEqual({ dividends: [1_400, 1_400], holder: 11_200 });
  });
});

describe("who can buy", () => {
  it("lawful captains at ordinary ports only", () => {
    expect(portStakeBlock(C, ok)).toBeNull();
    expect(portStakeBlock(C, { ...ok, playerSide: "neutral" })).toBe("NOT_LAWFUL");
    expect(portStakeBlock(C, { ...ok, playerSide: "pirate" })).toBe("NOT_LAWFUL");
    expect(portStakeBlock(C, { ...ok, archetype: "stardock" })).toBe("PROTECTED");
    expect(portStakeBlock(C, { ...ok, archetype: "pirate" })).toBe("UNDERWORLD_PORT");
    expect(portStakeBlock(C, { ...ok, archetype: "blackmarket" })).toBe("UNDERWORLD_PORT");
    expect(portStakeBlock(C, { ...ok, pirateHeld: true })).toBe("PIRATE_HELD");
    expect(portStakeBlock(C, { ...ok, alreadyStaked: true })).toBe("ALREADY_STAKED");
    expect(portStakeBlock(C, { ...ok, portStakes: C.maxStakesPerPort })).toBe("PORT_FULL");
    expect(portStakeBlock(C, { ...ok, playerStakes: C.maxStakesPerPlayer })).toBe("PLAYER_FULL");
    expect(portStakeBlock({ ...C, maxStakesPerPort: 0 }, ok)).toBe("STAKES_OFF");
  });
});

describe("port stake wipe rule", () => {
  it("pirate-side capture or raze wipes; lawful/neutral capture keeps", () => {
    expect(stakesSurvive({ kind: "raze" })).toBe(false);
    expect(stakesSurvive({ kind: "capture", pirateSide: isPirateSideAct("pirate", "independent") })).toBe(false);
    expect(stakesSurvive({ kind: "capture", pirateSide: isPirateSideAct("neutral", "pirate") })).toBe(false);
    expect(stakesSurvive({ kind: "capture", pirateSide: isPirateSideAct("neutral", "independent") })).toBe(true);
    expect(stakesSurvive({ kind: "capture", pirateSide: isPirateSideAct("federation", "federation") })).toBe(true);
  });
});

describe("validator", () => {
  it("defaults pass; over-committed shares are rejected", () => {
    expect(validateCaptureConfig(C)).toEqual([]);
    expect(validateCaptureConfig({ ...C, maxStakesPerPort: 11, stakeLevyShare: 0.1 }).join()).toMatch(/carved out of the levy/);
    expect(validateCaptureConfig({ ...C, stakeLevyShare: 0 }).join()).toMatch(/stakeLevyShare/);
    expect(validateCaptureConfig({ ...C, maxStakesPerPlayer: 1.5 }).join()).toMatch(/integers/);
  });
});
