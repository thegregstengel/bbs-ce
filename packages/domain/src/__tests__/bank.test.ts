/**
 * Bank bonds (#382, bank spec §6) — the never-mint invariants as property
 * tests over the pure math: the pool never goes negative, a settlement never
 * pays more than the pool holds, principal comes back exactly, and only sinks
 * may feed the pool.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_BANK_CONFIG,
  bankPoolFeed,
  bondAccruedCap,
  bondPoolShare,
  bondPurchaseBlock,
  bondYieldCap,
  earlyRedemption,
  mergeStoredBankConfig,
  projectBondYield,
  settleBonds,
  validateBankConfig,
} from "../bank.js";
import { seededRng } from "../index.js";

describe("bank config", () => {
  it("defaults validate, feed only sinks, and a partial row merges", () => {
    expect(validateBankConfig(DEFAULT_BANK_CONFIG)).toEqual([]);
    const merged = mergeStoredBankConfig({ bonds: { termHours: 72 } as never });
    expect(merged.bonds.termHours).toBe(72);
    expect(merged.bonds.yieldCapBps).toBe(DEFAULT_BANK_CONFIG.bonds.yieldCapBps);
    expect(merged.poolFeedBps).toEqual(DEFAULT_BANK_CONFIG.poolFeedBps);
    expect(mergeStoredBankConfig(null)).toEqual(DEFAULT_BANK_CONFIG);
  });

  it("rejects a faucet feeding the pool (that would be minting), unknown categories, and out-of-range bps", () => {
    const bad = (poolFeedBps: Record<string, number>) => validateBankConfig({ ...DEFAULT_BANK_CONFIG, poolFeedBps: poolFeedBps as never });
    expect(bad({ trade_sell: 100 }).join()).toMatch(/faucet/);
    expect(bad({ not_a_category: 100 }).join()).toMatch(/not a credit-ledger category/);
    expect(bad({ fines: 10_001 }).join()).toMatch(/\[0, 10000\]/);
    expect(bad({ bond_early_fee: 100 }).join()).toMatch(/in full/);
    expect(validateBankConfig({ ...DEFAULT_BANK_CONFIG, bonds: { ...DEFAULT_BANK_CONFIG.bonds, termHours: 0 } })).not.toEqual([]);
    expect(
      validateBankConfig({ ...DEFAULT_BANK_CONFIG, bonds: { ...DEFAULT_BANK_CONFIG.bonds, maxPrincipalPerPlayer: 1, minPrincipal: 10 } })
    ).not.toEqual([]);
  });
});

describe("pool feed", () => {
  it("takes the configured slice of a feeding sink, nothing from anything else, never more than the flow", () => {
    expect(bankPoolFeed(DEFAULT_BANK_CONFIG, "trade_tax", 1_000)).toBe(100);
    expect(bankPoolFeed(DEFAULT_BANK_CONFIG, "fines", 999)).toBe(99);
    expect(bankPoolFeed(DEFAULT_BANK_CONFIG, "ship_purchase", 1_000)).toBe(0);
    expect(bankPoolFeed(DEFAULT_BANK_CONFIG, "trade_sell", 1_000)).toBe(0);
    expect(bankPoolFeed(DEFAULT_BANK_CONFIG, "fines", 0)).toBe(0);
    expect(bankPoolFeed(DEFAULT_BANK_CONFIG, "fines", -5)).toBe(0);
    const all = { ...DEFAULT_BANK_CONFIG, poolFeedBps: { fines: 10_000 } };
    expect(bankPoolFeed(all, "fines", 1_234)).toBe(1_234);
  });
});

describe("bond math", () => {
  it("cap, accrual and pool share floor and never go negative", () => {
    expect(bondYieldCap(100_000, 200)).toBe(2_000);
    expect(bondYieldCap(99, 200)).toBe(1);
    expect(bondYieldCap(0, 200)).toBe(0);
    expect(bondAccruedCap(100_000, 200, 0, 1000)).toBe(0);
    expect(bondAccruedCap(100_000, 200, 500, 1000)).toBe(1_000);
    expect(bondAccruedCap(100_000, 200, 5_000, 1000)).toBe(2_000);
    expect(bondPoolShare(1_000, 25, 100)).toBe(250);
    expect(bondPoolShare(0, 25, 100)).toBe(0);
    // BigInt path: pool × principal well past 2^53.
    expect(bondPoolShare(9_000_000_000_000, 4_000_000_000, 8_000_000_000)).toBe(4_500_000_000_000);
  });

  it("projects a range: low = today's pool share (capped), high = the cap", () => {
    expect(projectBondYield({ principal: 100_000, yieldCapBps: 200, poolBalance: 0, totalOutstandingPrincipal: 100_000 })).toEqual({
      low: 0,
      high: 2_000,
    });
    expect(projectBondYield({ principal: 100_000, yieldCapBps: 200, poolBalance: 1_000, totalOutstandingPrincipal: 200_000 })).toEqual({
      low: 500,
      high: 2_000,
    });
    // A rich pool still never promises more than the cap.
    expect(projectBondYield({ principal: 100_000, yieldCapBps: 200, poolBalance: 1e9, totalOutstandingPrincipal: 100_000 }).low).toBe(2_000);
  });

  it("early redemption: principal − fee, the two summing to the principal exactly", () => {
    expect(earlyRedemption(100_000, 100)).toEqual({ fee: 1_000, returned: 99_000 });
    expect(earlyRedemption(100_000, 0)).toEqual({ fee: 0, returned: 100_000 });
    expect(earlyRedemption(10, 10_000)).toEqual({ fee: 10, returned: 0 });
  });

  it("purchase blocks in priority order", () => {
    const c = DEFAULT_BANK_CONFIG.bonds;
    const ok = { principal: 50_000, bankCredits: 1e6, activeCount: 0, activePrincipal: 0 };
    expect(bondPurchaseBlock(c, ok)).toBeNull();
    expect(bondPurchaseBlock({ ...c, enabled: false }, ok)).toBe("DISABLED");
    expect(bondPurchaseBlock(c, { ...ok, principal: c.minPrincipal - 1 })).toBe("TOO_SMALL");
    expect(bondPurchaseBlock(c, { ...ok, activeCount: c.maxActivePerPlayer })).toBe("TOO_MANY");
    expect(bondPurchaseBlock(c, { ...ok, activePrincipal: c.maxPrincipalPerPlayer })).toBe("OVER_LIMIT");
    expect(bondPurchaseBlock(c, { ...ok, bankCredits: 49_999 })).toBe("INSUFFICIENT_BANK");
  });
});

describe("settlement never mints (§6.1 / §6.4 property test)", () => {
  it("over random bond books and pool sequences: Σ yield ≤ pool, each yield ≤ entitlement, pool never negative", () => {
    const rng = seededRng(382);
    for (let trial = 0; trial < 500; trial++) {
      let pool = Math.floor(rng() * 50_000);
      const book = Array.from({ length: 1 + Math.floor(rng() * 12) }, (_, i) => {
        const principal = 10_000 + Math.floor(rng() * 2_000_000);
        return { id: `b${i}`, principal, entitlement: bondYieldCap(principal, 200), maturesAt: Math.floor(rng() * 10) };
      });
      let open = [...book];
      let paidTotal = 0;
      let fedTotal = pool;
      // Ten ticks: sinks feed the pool, the due bonds settle.
      for (let tick = 0; tick < 10 && open.length > 0; tick++) {
        const fed = Math.floor(rng() * 5_000);
        pool += fed;
        fedTotal += fed;
        const due = open.filter((b) => b.maturesAt <= tick);
        const outstanding = open.reduce((s, b) => s + b.principal, 0);
        const { payouts, totalYield } = settleBonds({ poolBalance: pool, totalOutstandingPrincipal: outstanding, bonds: due });
        expect(totalYield).toBeLessThanOrEqual(pool);
        for (const p of payouts) {
          const bond = due.find((b) => b.id === p.id)!;
          expect(p.yield).toBeGreaterThanOrEqual(0);
          expect(p.yield).toBeLessThanOrEqual(bond.entitlement);
          expect(p.principal).toBe(bond.principal); // principal back exactly
        }
        pool -= totalYield;
        paidTotal += totalYield;
        expect(pool).toBeGreaterThanOrEqual(0);
        open = open.filter((b) => !due.includes(b));
      }
      // Zero minting: every credit paid out was first fed in.
      expect(paidTotal).toBeLessThanOrEqual(fedTotal);
    }
  });

  it("a thin pool pays pro-rata by principal; a fat pool pays the caps", () => {
    const bonds = [
      { id: "a", principal: 300_000, entitlement: 6_000 },
      { id: "b", principal: 100_000, entitlement: 2_000 },
    ];
    const thin = settleBonds({ poolBalance: 1_000, totalOutstandingPrincipal: 400_000, bonds });
    expect(thin.payouts.map((p) => p.yield)).toEqual([750, 250]);
    const fat = settleBonds({ poolBalance: 1_000_000, totalOutstandingPrincipal: 400_000, bonds });
    expect(fat.payouts.map((p) => p.yield)).toEqual([6_000, 2_000]);
    // Settling only some bonds leaves the others' share in the pool.
    const partial = settleBonds({ poolBalance: 1_000, totalOutstandingPrincipal: 400_000, bonds: [bonds[1]!] });
    expect(partial.totalYield).toBe(250);
    const empty = settleBonds({ poolBalance: 0, totalOutstandingPrincipal: 400_000, bonds });
    expect(empty.totalYield).toBe(0);
  });
});
