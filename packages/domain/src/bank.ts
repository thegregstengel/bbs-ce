/**
 * Bank bonds + the sink-funded pool (#382, bank spec v1.0 §3 / §6).
 *
 * THE BANK NEVER MINTS. A bond's yield is paid ONLY out of a per-galaxy pool,
 * and the pool's only income is a slice of credits players were ALREADY
 * spending into existing sinks (port fees, provisions, mercenary wages,
 * fines — `poolFeedBps`) plus early-redemption fees. When the pool is thin the
 * yield shrinks toward zero; it can never go negative and it can never exceed
 * what the pool holds.
 *
 * Shape of a bond: a captain locks `principal` bank credits for `termHours`.
 * At maturity they get the principal back EXACTLY, plus a yield that is the
 * smaller of
 *   - the cap: principal × yieldCapBps (fixed at purchase), and
 *   - the bond's pro-rata share of the pool: pool × principal ÷ Σ principal
 *     of every outstanding bond (matured or not).
 * Because Σ(settling principal) ≤ Σ(outstanding principal), the shares paid in
 * one settlement can never add up to more than the pool — the invariant holds
 * by construction (asserted in `settleBonds`, CHECKed in the DB).
 *
 * Redeeming early returns the principal minus a fee and forfeits the yield;
 * the fee goes into the pool (it is a sink, `bond_early_fee`).
 *
 * Pure: no I/O, no clock. Times come in as numbers.
 */
import { CREDIT_FLOW_CATEGORIES, type CreditFlowCategory } from "./credit-ledger.js";

export interface BankBondsConfig {
  /** Off = no new bonds (outstanding bonds still mature and pay). */
  enabled: boolean;
  /** Bond term. Default 168h = 7 days (spec §3). */
  termHours: number;
  /** The most a bond can earn over its term, in basis points of principal (200 = 2%). */
  yieldCapBps: number;
  /** Smallest bond a captain can buy. */
  minPrincipal: number;
  /** Most principal one captain may have locked across all active bonds. */
  maxPrincipalPerPlayer: number;
  /** Most active bonds one captain may hold at once. */
  maxActivePerPlayer: number;
  /** Early-redemption fee, basis points of principal (paid into the pool). */
  earlyRedemptionFeeBps: number;
}

export interface BankConfig {
  bonds: BankBondsConfig;
  /**
   * Which existing SINKS feed the pool, and how much of each (basis points of
   * the credits spent). The full amount is still recorded as the sink on the
   * faucet/sink ledger — the pool is a slice of credits that already left the
   * players' hands, parked instead of burned.
   */
  poolFeedBps: Partial<Record<CreditFlowCategory, number>>;
}

export const DEFAULT_BANK_CONFIG: BankConfig = {
  bonds: {
    enabled: true,
    termHours: 168,
    yieldCapBps: 200,
    minPrincipal: 10_000,
    maxPrincipalPerPlayer: 5_000_000,
    maxActivePerPlayer: 5,
    earlyRedemptionFeeBps: 100,
  },
  poolFeedBps: {
    trade_tax: 1_000,
    provisions: 1_000,
    merc_wages: 1_000,
    fines: 1_000,
  },
};

/** Defaults-fallback: stored rows are partial; `bonds` merges field-by-field, `poolFeedBps` replaces whole. */
export function mergeStoredBankConfig(stored: Partial<BankConfig> | null | undefined): BankConfig {
  const s = (stored ?? {}) as Partial<BankConfig>;
  return {
    bonds: { ...DEFAULT_BANK_CONFIG.bonds, ...(s.bonds && typeof s.bonds === "object" ? s.bonds : {}) },
    poolFeedBps: s.poolFeedBps && typeof s.poolFeedBps === "object" ? { ...s.poolFeedBps } : { ...DEFAULT_BANK_CONFIG.poolFeedBps },
  };
}

/** The bond's own fee category — it reaches the pool in full, never through `poolFeedBps`. */
const POOL_FEE_CATEGORY: CreditFlowCategory = "bond_early_fee";

export function validateBankConfig(config: BankConfig): string[] {
  const errors: string[] = [];
  const b = config.bonds;
  if (!b || typeof b !== "object") return ["bank_config: bonds must be an object"];
  const int = (v: unknown, min: number) => Number.isInteger(v) && (v as number) >= min;
  if (typeof b.enabled !== "boolean") errors.push("bank_config: bonds.enabled must be a boolean");
  if (!int(b.termHours, 1)) errors.push("bank_config: bonds.termHours must be a positive integer");
  if (!int(b.yieldCapBps, 0) || b.yieldCapBps > 10_000) errors.push("bank_config: bonds.yieldCapBps must be an integer in [0, 10000]");
  if (!int(b.minPrincipal, 1)) errors.push("bank_config: bonds.minPrincipal must be a positive integer");
  if (!int(b.maxPrincipalPerPlayer, 1)) errors.push("bank_config: bonds.maxPrincipalPerPlayer must be a positive integer");
  else if (int(b.minPrincipal, 1) && b.maxPrincipalPerPlayer < b.minPrincipal) {
    errors.push("bank_config: bonds.maxPrincipalPerPlayer must be >= minPrincipal");
  }
  if (!int(b.maxActivePerPlayer, 1)) errors.push("bank_config: bonds.maxActivePerPlayer must be a positive integer");
  if (!int(b.earlyRedemptionFeeBps, 0) || b.earlyRedemptionFeeBps > 10_000) {
    errors.push("bank_config: bonds.earlyRedemptionFeeBps must be an integer in [0, 10000]");
  }
  if (!config.poolFeedBps || typeof config.poolFeedBps !== "object" || Array.isArray(config.poolFeedBps)) {
    errors.push("bank_config: poolFeedBps must be an object of sink category → basis points");
    return errors;
  }
  for (const [category, bps] of Object.entries(config.poolFeedBps)) {
    const def = (CREDIT_FLOW_CATEGORIES as Record<string, { kind: string }>)[category];
    // Doctrine: only credits that were ALREADY destroyed may fund the pool.
    if (!def) errors.push(`bank_config: poolFeedBps.${category} is not a credit-ledger category`);
    else if (def.kind !== "sink") errors.push(`bank_config: poolFeedBps.${category} is a faucet — only sinks may feed the pool`);
    else if (category === POOL_FEE_CATEGORY) errors.push(`bank_config: poolFeedBps.${category} always feeds the pool in full — remove it`);
    if (!int(bps, 0) || (bps as number) > 10_000) errors.push(`bank_config: poolFeedBps.${category} must be an integer in [0, 10000]`);
  }
  return errors;
}

// ---------------------------------------------------------------------------
// Pool feed
// ---------------------------------------------------------------------------

/** The slice of a sink flow that is parked in the pool instead of burned. Never more than the flow. */
export function bankPoolFeed(config: BankConfig, category: CreditFlowCategory, amount: number): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  const bps = config.poolFeedBps[category] ?? 0;
  if (!(bps > 0)) return 0;
  return Math.min(Math.floor(amount), Number((BigInt(Math.floor(amount)) * BigInt(Math.min(bps, 10_000))) / 10_000n));
}

// ---------------------------------------------------------------------------
// Bond math (BigInt inside: pool × principal can exceed 2^53)
// ---------------------------------------------------------------------------

/** The most a bond can ever earn: principal × capBps, floored. */
export function bondYieldCap(principal: number, yieldCapBps: number): number {
  if (!(principal > 0) || !(yieldCapBps > 0)) return 0;
  return Number((BigInt(Math.floor(principal)) * BigInt(Math.floor(yieldCapBps))) / 10_000n);
}

/**
 * What a bond has EARNED toward its cap after `elapsedMs` of a `termMs` term
 * (linear accrual — used only for season-end settlement of immature bonds).
 */
export function bondAccruedCap(principal: number, yieldCapBps: number, elapsedMs: number, termMs: number): number {
  const cap = bondYieldCap(principal, yieldCapBps);
  if (cap <= 0 || !(termMs > 0) || !(elapsedMs > 0)) return 0;
  if (elapsedMs >= termMs) return cap;
  return Number((BigInt(cap) * BigInt(Math.floor(elapsedMs))) / BigInt(Math.floor(termMs)));
}

/** A bond's pro-rata claim on the pool: pool × principal ÷ Σ outstanding principal, floored. */
export function bondPoolShare(poolBalance: number, principal: number, totalOutstandingPrincipal: number): number {
  if (!(poolBalance > 0) || !(principal > 0) || !(totalOutstandingPrincipal > 0)) return 0;
  const p = Math.min(principal, totalOutstandingPrincipal);
  return Number((BigInt(Math.floor(poolBalance)) * BigInt(Math.floor(p))) / BigInt(Math.floor(totalOutstandingPrincipal)));
}

export interface BondProjection {
  /** Yield if the pool did not grow from here and everyone's bond paid its share. */
  low: number;
  /** The cap — what the bond earns if the pool can cover it. */
  high: number;
}

/**
 * The "projected yield" range a captain sees. `totalOutstandingPrincipal`
 * must INCLUDE this bond (for a quote, pass outstanding + the new principal).
 * Low is today's pool share (capped); high is the cap. Neither is a promise —
 * that is why it is shown as a range.
 */
export function projectBondYield(input: {
  principal: number;
  yieldCapBps: number;
  poolBalance: number;
  totalOutstandingPrincipal: number;
}): BondProjection {
  const high = bondYieldCap(input.principal, input.yieldCapBps);
  const low = Math.min(high, bondPoolShare(input.poolBalance, input.principal, input.totalOutstandingPrincipal));
  return { low, high };
}

export interface SettlingBond {
  id: string;
  principal: number;
  /** The most this bond may take (its cap, or its accrued cap at season end). */
  entitlement: number;
}

export interface BondSettlement {
  payouts: Array<{ id: string; principal: number; yield: number }>;
  /** Σ yield — what leaves the pool. Always ≤ poolBalance. */
  totalYield: number;
}

/**
 * Settle a batch of bonds against the pool. Every bond is paid
 * min(entitlement, its pro-rata share of the pool across ALL outstanding
 * principal) — so a batch never takes another batch's share, and the total
 * can never exceed the pool. Principal is returned exactly; it never touches
 * the pool.
 */
export function settleBonds(input: {
  poolBalance: number;
  totalOutstandingPrincipal: number;
  bonds: readonly SettlingBond[];
}): BondSettlement {
  const pool = Math.max(0, Math.floor(input.poolBalance));
  const settlingPrincipal = input.bonds.reduce((s, b) => s + b.principal, 0);
  // Outstanding can never be less than what is settling (the settling bonds are outstanding).
  const outstanding = Math.max(input.totalOutstandingPrincipal, settlingPrincipal);
  const payouts = input.bonds.map((b) => ({
    id: b.id,
    principal: b.principal,
    yield: Math.max(0, Math.min(Math.floor(b.entitlement), bondPoolShare(pool, b.principal, outstanding))),
  }));
  const totalYield = payouts.reduce((s, p) => s + p.yield, 0);
  if (totalYield > pool) throw new Error(`settleBonds: payouts ${totalYield} exceed pool ${pool}`); // unreachable by construction
  return { payouts, totalYield };
}

/** Early redemption: principal back minus the fee; the yield is forfeited. */
export function earlyRedemption(principal: number, feeBps: number): { fee: number; returned: number } {
  const fee = Math.min(principal, bondYieldCap(principal, feeBps));
  return { fee, returned: principal - fee };
}

export type BondPurchaseBlock = "DISABLED" | "TOO_SMALL" | "TOO_MANY" | "OVER_LIMIT" | "INSUFFICIENT_BANK";

/** Why a captain may not buy a bond of `principal` right now, or null. */
export function bondPurchaseBlock(
  config: BankBondsConfig,
  input: { principal: number; bankCredits: number; activeCount: number; activePrincipal: number }
): BondPurchaseBlock | null {
  if (!config.enabled) return "DISABLED";
  if (!Number.isInteger(input.principal) || input.principal < config.minPrincipal) return "TOO_SMALL";
  if (input.activeCount >= config.maxActivePerPlayer) return "TOO_MANY";
  if (input.activePrincipal + input.principal > config.maxPrincipalPerPlayer) return "OVER_LIMIT";
  if (input.bankCredits < input.principal) return "INSUFFICIENT_BANK";
  return null;
}
