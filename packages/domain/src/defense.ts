/**
 * Defense contracts (§16 ruling, walkthrough defense-station tolls) —
 * purchasable PvP immunity sold where the `defense` port service operates
 * (federation ports, the Stardock, the Merchant Exchange — never the
 * Pirate Haven). WALLET-ONLY by doctrine: the v1 bank-draw is dead.
 *
 * Contracts STACK additively on the player's existing `pvp_immune_until`
 * window (the same column the 2-minute post-loss immunity uses): extend,
 * never replace. Values live in config (`defense_contracts` in game_config);
 * the defaults below are the baseline numbers.
 */

export interface DefenseContractConfig {
  /** Wallet price per contract. */
  price: number;
  /** Immunity hours added per contract (stacks onto any live window). */
  hours: number;
}

export const DEFAULT_DEFENSE_CONTRACT_CONFIG: DefenseContractConfig = {
  price: 4_000,
  hours: 2,
};

export function validateDefenseContractConfig(config: DefenseContractConfig): string[] {
  const errors: string[] = [];
  if (!Number.isFinite(config?.price) || config.price < 1) errors.push("defense_contracts: price must be >= 1");
  if (!Number.isFinite(config?.hours) || config.hours <= 0) errors.push("defense_contracts: hours must be > 0");
  return errors;
}

/**
 * THE stacking rule (ms flavor — the primitive): a new window extends the
 * LATER of now and the current window; immunity is never shortened or
 * replaced. EVERY pvp_immune_until write goes through here — the 2026-08-04
 * playtest found a lost fleet strike vaporising 1h46m of purchased contract
 * because the post-loss window was written raw.
 */
export function stackImmunityMs(current: Date | null, now: Date, ms: number): Date {
  const base = current && current > now ? current.getTime() : now.getTime();
  return new Date(base + ms);
}

/** Contract flavor of the same rule: extend by `hours`. */
export function stackImmunity(current: Date | null, now: Date, hours: number): Date {
  return stackImmunityMs(current, now, hours * 3600_000);
}

/** THE immunity predicate — one copy of `until > now` for every read site. */
export function isPvpImmune(until: Date | null | undefined, now: Date): boolean {
  return !!until && until > now;
}
