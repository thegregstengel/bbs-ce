/**
 * The faucet/sink vocabulary (#332, tuning plan §8.2) — THE one copy.
 *
 * Every credit that enters or leaves the economy is recorded into
 * `credit_ledger_daily` under one of these categories, in the same
 * transaction as the credit write (`recordCreditFlow` in @bbs/jobs). Whether a
 * category is a FAUCET (credits minted) or a SINK (credits destroyed) is part
 * of the vocabulary, never decided at the call site — so a call site cannot
 * record a fine as income.
 *
 * "The economy" is every place a player's credits can sit: wallet, bank,
 * corp bank, starbase vault, trading-post till, and player-bounty escrow.
 * Moving credits between those places is a TRANSFER and is never recorded:
 * bank deposits, corp deposits/withdrawals, vault moves, PvP loot, planet
 * wallet raids, player-posted bounty escrow (post → collect/refund), trading
 * post purchases/collections/robberies, season-end corp distribution. The
 * bank never mints (doctrine). What remains is minted from, or burned into,
 * the game itself.
 *
 * Adding a category: add it here AND to the `credit_ledger_category` CHECK in
 * packages/db (platform.ts) + a migration — the domain test
 * `credit-ledger.test.ts` fails the build until the two lists agree.
 */

export type CreditFlowKind = "faucet" | "sink";

export interface CreditFlowCategoryDef {
  kind: CreditFlowKind;
  /** Console label. */
  label: string;
}

export const CREDIT_FLOW_CATEGORIES = {
  // ---- Faucets: credits minted by the game --------------------------------
  starter_grant: { kind: "faucet", label: "Starter grant" },
  trade_sell: { kind: "faucet", label: "Port sales (gross)" },
  npc_trade_sell: { kind: "faucet", label: "Sales to NPC traders" },
  contraband_sale: { kind: "faucet", label: "Contraband sales" },
  port_tax_skim: { kind: "faucet", label: "Held-port tax skim (corp share of tax)" },
  npc_loot: { kind: "faucet", label: "NPC loot & head money" },
  siege_loot: { kind: "faucet", label: "Port siege skim" },
  raze_loot: { kind: "faucet", label: "Port raze loot" },
  port_levy: { kind: "faucet", label: "Held-port protection levy" },
  // #364: a stakeholder's slice of a port's levy — carved OUT of it (the
  // holder's port_levy row is net of it), so levy + dividends never exceed
  // portLevyPerTick.
  port_stake_dividend: { kind: "faucet", label: "Port stake dividends (levy share)" },
  faction_bounty: { kind: "faucet", label: "Faction bounty claims" },
  mission_reward: { kind: "faucet", label: "Mission rewards" },
  goal_reward: { kind: "faucet", label: "Goal rewards" },
  landmark_payout: { kind: "faucet", label: "Landmark payouts" },
  planet_export: { kind: "faucet", label: "Planet export dividends" },
  ship_trade_in: { kind: "faucet", label: "Ship trade-ins" },
  // #396 (next season): half the stat-rung catalog value of a traded-in hull.
  ship_rung_refund: { kind: "faucet", label: "Upgrade-rung refunds (hull trade-ins)" },
  trading_post_sales: { kind: "faucet", label: "Trading-post NPC sales" },
  // #382: bond yield is paid OUT OF the bank pool, never minted — the pool is
  // nothing but slices of sinks recorded in full when they were spent (see
  // packages/domain/src/bank.ts). Recorded here so the ledger's net stays the
  // true change in player-held credits: the slice left as a sink, comes back
  // as this row. Σ bond_yield ≤ Σ pool inflow, always (bank_pool CHECKs).
  bond_yield: { kind: "faucet", label: "Bond yield (paid from the sink-funded pool — never minted)" },

  // ---- Sinks: credits destroyed by the game -------------------------------
  trade_buy: { kind: "sink", label: "Port purchases (gross)" },
  trade_tax: { kind: "sink", label: "Port tax & fees" },
  npc_trade_buy: { kind: "sink", label: "Purchases from NPC traders" },
  contraband_buy: { kind: "sink", label: "Contraband purchases" },
  fines: { kind: "sink", label: "Fines" },
  bribes: { kind: "sink", label: "Bribes" },
  pirate_tribute: { kind: "sink", label: "Pirate tribute (surrender)" },
  arrest_seizure: { kind: "sink", label: "Arrest seizures" },
  bounty_payoff: { kind: "sink", label: "Bounty payoffs" },
  bounty_post_fee: { kind: "sink", label: "Bounty posting fees" },
  ship_purchase: { kind: "sink", label: "Ship purchases" },
  ship_upgrade: { kind: "sink", label: "Ship upgrades, drives & modules" },
  ship_rename: { kind: "sink", label: "Ship renames" },
  ship_refit: { kind: "sink", label: "Drive refits (hull swaps)" },
  epic_recommission: { kind: "sink", label: "Epic re-commissions (lost hulls rebuilt)" },
  repairs: { kind: "sink", label: "Repairs" },
  munitions: { kind: "sink", label: "Fighter & torpedo restock" },
  provisions: { kind: "sink", label: "Provisions" },
  port_intel: { kind: "sink", label: "Port intel" },
  defense_contract: { kind: "sink", label: "Defense contracts" },
  limpet_sweep: { kind: "sink", label: "Limpet sweeps" },
  informant_hire: { kind: "sink", label: "Port informants" },
  item_purchase: { kind: "sink", label: "Item purchases" },
  merc_hire: { kind: "sink", label: "Mercenary hire fees" },
  merc_wages: { kind: "sink", label: "Mercenary wages" },
  planet_claim: { kind: "sink", label: "Planet claims" },
  planet_structure: { kind: "sink", label: "Planet structures" },
  planet_mines: { kind: "sink", label: "Planet minefields" },
  starbase_build: { kind: "sink", label: "Starbase commissions" },
  trading_post_build: { kind: "sink", label: "Trading-post builds & upgrades" },
  corp_creation: { kind: "sink", label: "Corp charters" },
  corp_banner_fee: { kind: "sink", label: "Corp banner changes" },
  port_upkeep: { kind: "sink", label: "Held-port upkeep" },
  port_fortify: { kind: "sink", label: "Port fortification (garrison fighters)" },
  port_stake: { kind: "sink", label: "Lawful port stakes bought" },
  // #382: early-redemption fee on a bank bond — paid into the bond pool in full.
  bond_early_fee: { kind: "sink", label: "Bond early-redemption fees (to the bond pool)" },
  luxury_purchase: { kind: "sink", label: "Luxury catalog purchases" },
  corp_dissolved: { kind: "sink", label: "Dissolved corp banks" },
  asset_forfeit: { kind: "sink", label: "Forfeited vaults & tills" },
  admin_reset: { kind: "sink", label: "Console resets (balance wiped)" },
  enrollment_reaped: { kind: "sink", label: "Reaped idle enrollments" },
} as const satisfies Record<string, CreditFlowCategoryDef>;

export type CreditFlowCategory = keyof typeof CREDIT_FLOW_CATEGORIES;

/** Every category, in vocabulary order (faucets first). */
export const CREDIT_FLOW_CATEGORY_KEYS = Object.keys(CREDIT_FLOW_CATEGORIES) as CreditFlowCategory[];

export function creditFlowKind(category: CreditFlowCategory): CreditFlowKind {
  return CREDIT_FLOW_CATEGORIES[category].kind;
}

// ---------------------------------------------------------------------------
// Console read model — pure fold over the stored daily rows.
// ---------------------------------------------------------------------------

export interface CreditLedgerRow {
  /** UTC calendar day, `YYYY-MM-DD`. */
  day: string;
  category: string;
  amount: number;
  entries: number;
}

export interface CreditLedgerDay {
  day: string;
  faucets: number;
  sinks: number;
  /** faucets − sinks: positive = the money supply grew that day. */
  net: number;
  /** The day's largest faucet / sink category, or null when there was none. */
  topFaucet: { category: string; amount: number } | null;
  topSink: { category: string; amount: number } | null;
}

export interface CreditLedgerCategoryTotal {
  category: string;
  label: string;
  kind: CreditFlowKind;
  amount: number;
  entries: number;
}

export interface CreditLedgerSummary {
  /** Newest first. Days with no rows are omitted. */
  days: CreditLedgerDay[];
  totals: { faucets: number; sinks: number; net: number };
  /** Window totals per category, largest first within each kind. */
  categories: CreditLedgerCategoryTotal[];
}

function defOf(category: string): CreditFlowCategoryDef | null {
  return (CREDIT_FLOW_CATEGORIES as Record<string, CreditFlowCategoryDef>)[category] ?? null;
}

/**
 * Fold daily ledger rows into the console's view. Rows whose category is not
 * in the vocabulary are ignored (the DB CHECK makes that unreachable; this
 * keeps a renamed category from crashing the page).
 */
export function summarizeCreditLedger(rows: readonly CreditLedgerRow[]): CreditLedgerSummary {
  const byDay = new Map<string, CreditLedgerDay>();
  const byCategory = new Map<string, CreditLedgerCategoryTotal>();
  for (const row of rows) {
    const def = defOf(row.category);
    if (!def) continue;
    const day = byDay.get(row.day) ?? { day: row.day, faucets: 0, sinks: 0, net: 0, topFaucet: null, topSink: null };
    const topKey = def.kind === "faucet" ? "topFaucet" : "topSink";
    if (def.kind === "faucet") day.faucets += row.amount;
    else day.sinks += row.amount;
    day.net = day.faucets - day.sinks;
    // Rows are unique per (day, category), so a straight max is the day's top.
    if (!day[topKey] || row.amount > day[topKey]!.amount) day[topKey] = { category: row.category, amount: row.amount };
    byDay.set(row.day, day);
    const cat = byCategory.get(row.category) ?? { category: row.category, label: def.label, kind: def.kind, amount: 0, entries: 0 };
    cat.amount += row.amount;
    cat.entries += row.entries;
    byCategory.set(row.category, cat);
  }
  const days = [...byDay.values()].sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));
  const faucets = days.reduce((s, d) => s + d.faucets, 0);
  const sinks = days.reduce((s, d) => s + d.sinks, 0);
  const categories = [...byCategory.values()].sort((a, b) =>
    a.kind !== b.kind ? (a.kind === "faucet" ? -1 : 1) : b.amount - a.amount
  );
  return { days, totals: { faucets, sinks, net: faucets - sinks }, categories };
}
