/**
 * Mercenaries — the tavern retinue (mercenaries & trader-interactions spec §2).
 *
 * PURE: the tier table shape, hire eligibility, wage/desertion arithmetic and
 * the config validator. Nothing in here knows about PvP — the firewall that
 * keeps the retinue out of player-vs-player fights is STRUCTURAL (§2.4): the
 * bonus is attached by the participant builders only at NPC-opponent call
 * sites, so there is no flag in this file (or the resolver) that could be
 * flipped the wrong way.
 */
import { meetsLevelGate, type XpCurve } from "./progression.js";

export type MercFaction = "federation" | "pirate";

/** One rung of the retinue ladder (§2.1). The two faction lines mirror it exactly. */
export interface MercTierRow {
  key: string;
  /** Neutral display name — faction lines rename it (flavor only, §2.2). */
  name: string;
  /** Fractional combat-power multiplier in PvE only. */
  bonus: number;
  hireFee: number;
  wagePerTick: number;
  /**
   * THE level gate for this tier. Deliberately lives here and not in the
   * progression `gates` table: §7 already makes it a validated column of this
   * config (strictly monotonic), and a second copy would be a mirror.
   * EXCEPT on seasons pinned from W4 on (#385): their progression row
   * carries `mercenary:<tier>` gates, laid over this value at read time by
   * `mercenariesWithSeasonGates` (season-ruleset.ts) — the season's pin
   * wins, this stays the fallback for unpinned galaxies.
   */
  minLevel: number;
}

/** §2.2 faction flavor — stat mirrors, different names and copy. */
export interface MercLineRow {
  faction: MercFaction;
  /** Company name on the hire card ("Federation Auxiliary" / "Cutthroat Company"). */
  line: string;
  /** Per-tier display names keyed by tier key. */
  tierNames: Record<string, string>;
}

export interface MercenariesConfig {
  tiers: MercTierRow[];
  /** Hard cap in 4h world ticks — 12 = 48h (§2.3). */
  maxContractTicks: number;
  /** Losing a PvE fight the retinue was in ends the contract (§2.3). */
  desertOnLoss: boolean;
  /** ±alignment hostility bucket that locks a line out (§2.2). */
  alignmentGate: number;
  lines: MercLineRow[];
  /**
   * OPTIONAL (live rows predate it): port archetype → the line it hires,
   * read via {@link mercHiringArchetypesOf}. Keeping the mapping HERE rather
   * than on the `tavern` service list means a live galaxy's Pirate Haven
   * hires Cutthroats with no console paste (§9 Q1's default answer, applied
   * without a catalog dependency).
   */
  hiringArchetypes?: Record<string, MercFaction>;
}

/** §7 validator ceiling: no retinue may out-earn the whole benefit curve. */
export const MERC_BONUS_CAP = 0.15;

export const DEFAULT_MERC_HIRING_ARCHETYPES: Record<string, MercFaction> = {
  stardock: "federation",
  pirate: "pirate",
  pirate_haven: "pirate",
};

export const DEFAULT_MERCENARIES_CONFIG: MercenariesConfig = {
  tiers: [
    { key: "escort_wing", name: "Escort Wing", bonus: 0.04, hireFee: 2_000, wagePerTick: 250, minLevel: 5 },
    { key: "veteran_wing", name: "Veteran Wing", bonus: 0.08, hireFee: 8_000, wagePerTick: 750, minLevel: 12 },
    { key: "elite_wing", name: "Elite Wing", bonus: 0.12, hireFee: 25_000, wagePerTick: 2_000, minLevel: 22 },
  ],
  maxContractTicks: 12,
  desertOnLoss: true,
  alignmentGate: 300,
  lines: [
    {
      faction: "federation",
      line: "Federation Auxiliary",
      tierNames: { escort_wing: "Marine Escort", veteran_wing: "Marine Veterans", elite_wing: "Fleet Irregulars" },
    },
    {
      faction: "pirate",
      line: "Cutthroat Company",
      tierNames: { escort_wing: "Hired Guns", veteran_wing: "Reaver Wing", elite_wing: "Warlord's Chosen" },
    },
  ],
  hiringArchetypes: DEFAULT_MERC_HIRING_ARCHETYPES,
};

/** One-path accessor: stored partials merge over the shipped map. */
export function mercHiringArchetypesOf(config: MercenariesConfig): Record<string, MercFaction> {
  return { ...DEFAULT_MERC_HIRING_ARCHETYPES, ...(config.hiringArchetypes ?? {}) };
}

export function mercTierOf(config: MercenariesConfig, key: string): MercTierRow | undefined {
  return config.tiers.find((t) => t.key === key);
}

export function mercLineOf(config: MercenariesConfig, faction: MercFaction): MercLineRow | undefined {
  return config.lines.find((l) => l.faction === faction);
}

/** Which line (if any) the port in front of you recruits for. */
export function mercFactionForArchetype(config: MercenariesConfig, archetype: string): MercFaction | null {
  return mercHiringArchetypesOf(config)[archetype] ?? null;
}

/** Flavor name for a tier on a line — falls back to the neutral tier name. */
export function mercTierDisplayName(config: MercenariesConfig, faction: MercFaction, tierKey: string): string {
  return mercLineOf(config, faction)?.tierNames[tierKey] ?? mercTierOf(config, tierKey)?.name ?? tierKey;
}

/**
 * §2.2 alignment gate — the ±300 hostility bucket, same threshold as capital
 * docking. Neutrals (−299..+299) may hire either side.
 */
export function canHireLine(alignment: number, faction: MercFaction, config: MercenariesConfig): boolean {
  const gate = config.alignmentGate;
  return faction === "federation" ? alignment > -gate : alignment < gate;
}

/** Level gate for a tier, curve-aware (the same check every other gate uses). */
export function meetsMercLevelGate(xp: number, tier: MercTierRow, curve: XpCurve): boolean {
  return meetsLevelGate(xp, tier.minLevel, curve);
}

/** The retinue's PvE power multiplier for a tier key (unknown key = none). */
export function retinueBonusOf(config: MercenariesConfig, tierKey: string | null | undefined): number {
  if (!tierKey) return 0;
  const bonus = mercTierOf(config, tierKey)?.bonus;
  return typeof bonus === "number" && bonus > 0 ? bonus : 0;
}

/** Why a contract ended, or null when it survives the tick. */
export type MercDesertionReason = "unpaid" | "expired" | "defeat" | "dismissed" | "replaced";

export interface WageTickOutcome {
  /** Wage owed this tick (0 when the tier vanished from the catalog). */
  wage: number;
  /** Credits actually taken — 0 on desertion (mercs don't take IOUs). */
  charge: number;
  /** Ticks paid after this one. */
  ticksPaid: number;
  /** Non-null = the contract is over. */
  end: MercDesertionReason | null;
}

/**
 * §2.3 wage lifecycle, as one pure step. WALLET only — the caller must never
 * reach into the bank. An uncollectable tick deserts BEFORE any charge; a
 * funded tick that hits `maxContractTicks` pays and then expires.
 */
export function resolveWageTick(
  config: MercenariesConfig,
  contract: { tierKey: string; ticksPaid: number },
  walletCredits: number
): WageTickOutcome {
  const tier = mercTierOf(config, contract.tierKey);
  // A tier deleted by a season edit can't be priced — end it rather than
  // silently running a free retinue.
  if (!tier) return { wage: 0, charge: 0, ticksPaid: contract.ticksPaid, end: "expired" };
  const wage = Math.max(0, Math.floor(tier.wagePerTick));
  if (walletCredits < wage) return { wage, charge: 0, ticksPaid: contract.ticksPaid, end: "unpaid" };
  const ticksPaid = contract.ticksPaid + 1;
  return { wage, charge: wage, ticksPaid, end: ticksPaid >= config.maxContractTicks ? "expired" : null };
}

/** Ticks left before the hard cap bites (§2.3) — 0 = this was the last one. */
export function ticksRemaining(config: MercenariesConfig, ticksPaid: number): number {
  return Math.max(0, config.maxContractTicks - ticksPaid);
}

export function validateMercenariesConfig(config: MercenariesConfig): string[] {
  const errors: string[] = [];
  if (!Array.isArray(config.tiers) || config.tiers.length === 0) {
    errors.push("mercenaries: tiers must be a non-empty array");
    return errors;
  }
  const keys = new Set<string>();
  for (const tier of config.tiers) {
    if (!tier.key) errors.push("mercenaries: tier missing key");
    if (keys.has(tier.key)) errors.push(`mercenaries: duplicate tier key ${tier.key}`);
    keys.add(tier.key);
    if (!(tier.bonus > 0) || tier.bonus > MERC_BONUS_CAP) {
      errors.push(`mercenaries ${tier.key}: bonus must be in (0, ${MERC_BONUS_CAP}]`);
    }
    if (!Number.isInteger(tier.hireFee) || tier.hireFee < 0) errors.push(`mercenaries ${tier.key}: hireFee must be a non-negative integer`);
    if (!Number.isInteger(tier.wagePerTick) || tier.wagePerTick < 0) {
      errors.push(`mercenaries ${tier.key}: wagePerTick must be a non-negative integer`);
    }
    if (!Number.isInteger(tier.minLevel) || tier.minLevel < 1) errors.push(`mercenaries ${tier.key}: minLevel must be a positive integer`);
  }
  // §7: strictly monotonic in fee, bonus AND level — a ladder that doubles
  // back would make a cheaper tier strictly better.
  for (let i = 1; i < config.tiers.length; i++) {
    const prev = config.tiers[i - 1]!;
    const row = config.tiers[i]!;
    if (!(row.bonus > prev.bonus)) errors.push(`mercenaries ${row.key}: bonus must exceed ${prev.key}`);
    if (!(row.hireFee > prev.hireFee)) errors.push(`mercenaries ${row.key}: hireFee must exceed ${prev.key}`);
    if (!(row.minLevel > prev.minLevel)) errors.push(`mercenaries ${row.key}: minLevel must exceed ${prev.key}`);
    if (!(row.wagePerTick >= prev.wagePerTick)) errors.push(`mercenaries ${row.key}: wagePerTick must not fall below ${prev.key}`);
  }
  if (!Number.isInteger(config.maxContractTicks) || config.maxContractTicks < 1) {
    errors.push("mercenaries: maxContractTicks must be a positive integer");
  }
  if (typeof config.desertOnLoss !== "boolean") errors.push("mercenaries: desertOnLoss must be a boolean");
  if (!Number.isFinite(config.alignmentGate) || config.alignmentGate < 0) errors.push("mercenaries: alignmentGate must be >= 0");
  if (!Array.isArray(config.lines) || config.lines.length === 0) {
    errors.push("mercenaries: lines must be a non-empty array");
  } else {
    for (const line of config.lines) {
      if (line.faction !== "federation" && line.faction !== "pirate") {
        errors.push(`mercenaries lines: unknown faction ${String(line.faction)}`);
      }
      if (!line.line) errors.push(`mercenaries lines: ${String(line.faction)} missing line name`);
      for (const key of keys) {
        if (!line.tierNames?.[key]) errors.push(`mercenaries lines ${String(line.faction)}: missing name for tier ${key}`);
      }
    }
  }
  if (config.hiringArchetypes) {
    for (const [archetype, faction] of Object.entries(mercHiringArchetypesOf(config))) {
      if (faction !== "federation" && faction !== "pirate") {
        errors.push(`mercenaries hiringArchetypes: ${archetype} maps to unknown faction ${String(faction)}`);
      }
    }
  }
  return errors;
}
