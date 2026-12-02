/**
 * Corporation rules — v1 corps/* semantics with the C3 decisions applied:
 * member cap max(10, maxPlayers/5) (v1: max(3, /10) — corps were tiny),
 * #1076 flows first-class (invites, approve-auto-joins), and the previously
 * dead policy toggles defined here as REAL gates (their enforcement points
 * live in the modules that own storage/defenses/planets).
 */

export const CORP_CREATION_COST = 50_000;
export const CORP_NAME_BOUNDS = { min: 3, max: 50, label: "Corporation name" } as const;
export const CORP_BANK_TX_MIN = 1;
export const CORP_BANK_TX_MAX = 10_000_000;

export type CorpRole = "leader" | "officer" | "member";
export type CorpJoinPolicy = "open" | "request" | "invite";

/** C3: cap = max(10, maxPlayers/5) — computed at creation from the season. */
export function corpMemberCap(seasonMaxPlayers: number): number {
  return Math.max(10, Math.floor(seasonMaxPlayers / 5));
}

/** v1 stable slug — doubles as the cosmetic legacy key (C3 re-registration). */
export function corpSlug(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
}

export interface CorpPolicies {
  storage: { view: boolean; deposit: boolean; withdraw: boolean };
  defenses: { view: boolean; place: boolean; clear: boolean };
  planet: { build: boolean };
  bank: { spend: boolean };
}

/** v1 defaults — members can see/contribute; spending/clearing needs rank or a toggle. */
export const DEFAULT_CORP_POLICIES: CorpPolicies = {
  storage: { view: true, deposit: true, withdraw: false },
  defenses: { view: true, place: true, clear: false },
  planet: { build: false },
  bank: { spend: false },
};

export function normalizePolicies(raw: unknown): CorpPolicies {
  const p = (raw ?? {}) as Partial<Record<keyof CorpPolicies, Record<string, boolean>>>;
  return {
    storage: { ...DEFAULT_CORP_POLICIES.storage, ...p.storage },
    defenses: { ...DEFAULT_CORP_POLICIES.defenses, ...p.defenses },
    planet: { ...DEFAULT_CORP_POLICIES.planet, ...p.planet },
    bank: { ...DEFAULT_CORP_POLICIES.bank, ...p.bank },
  };
}

/**
 * The management permission ladder (v1 manageCorpV1 rules).
 * Officers manage day-to-day; structural changes are the leader's.
 */
export const CORP_PERMISSIONS = {
  invite: ["leader", "officer"],
  handleRequest: ["leader", "officer"],
  setPolicies: ["leader", "officer"],
  setNotice: ["leader", "officer"],
  kick: ["leader", "officer"], // officers may kick members only — see canKick
  promote: ["leader"],
  demote: ["leader"],
  transferLeadership: ["leader"],
  setJoinPolicy: ["leader"],
  // Corp alignment spec §4.1: the banner is the corp's IDENTITY, so it sits
  // beside setJoinPolicy/transferLeadership on the leader-only rung — not
  // with the day-to-day officer powers.
  setAlignment: ["leader"],
} as const satisfies Record<string, readonly CorpRole[]>;

export function hasPermission(role: CorpRole, action: keyof typeof CORP_PERMISSIONS): boolean {
  return (CORP_PERMISSIONS[action] as readonly CorpRole[]).includes(role);
}

/** v1: leaders kick any non-leader; officers kick members only; nobody kicks the leader. */
export function canKick(actor: CorpRole, target: CorpRole): boolean {
  if (target === "leader") return false;
  if (actor === "leader") return true;
  return actor === "officer" && target === "member";
}

/** Members withdraw only when the bank.spend toggle allows; rank always may. */
export function canWithdraw(role: CorpRole, policies: CorpPolicies): boolean {
  return role === "leader" || role === "officer" || policies.bank.spend;
}

/**
 * Corp-planet storage (#408): members obey the storage toggles; rank always
 * may — the same ladder as the bank (canWithdraw) and member construction.
 * The deed holder is not a "member" here: the owner always may.
 */
export function canUseCorpStorage(role: CorpRole | null, policies: CorpPolicies, direction: "deposit" | "withdraw"): boolean {
  if (role === "leader" || role === "officer") return true;
  return direction === "deposit" ? policies.storage.deposit : policies.storage.withdraw;
}

/**
 * A corpmate's planet garrison (#409). Deploying Security Personnel is a
 * gift to the corp's planet — any corp member may. Withdrawing spends
 * another member's garrison, which planet-defense spec §7.4 gates on
 * `planet.build` (the same key as laying mines from it); rank always may.
 * The deed holder is not a "member" here: the owner always may.
 */
export function canUseCorpGarrison(role: CorpRole | null, policies: CorpPolicies, direction: "deploy" | "withdraw"): boolean {
  if (direction === "deploy") return true;
  if (role === "leader" || role === "officer") return true;
  return policies.planet.build;
}

/**
 * The corp ledger vocabulary (v1 `corps/{id}/logs`, restored).
 *
 * A shared treasury with no member-visible record of who withdrew what is a
 * trust hole: members cannot hold a leader to account and a leader cannot
 * prove they did nothing. Every bank movement and every management action
 * writes exactly one row of one of these types, IN the same transaction as
 * the action — so a successful action can never lack its record, and a
 * rolled-back one can never leave a phantom.
 *
 * THIS is the one copy of the vocabulary: the `corp_ledger_action` CHECK in
 * @bbs/db, the zod enum in @bbs/contracts, and the client's phrasing table
 * all derive from it. Adding a member means adding it in all four places —
 * an invariant test asserts contracts and the DB agree with this list.
 */
export const CORP_LEDGER_ACTIONS = [
  // Treasury
  "bank_deposit",
  "bank_withdraw",
  "fleet_loot", // fleet PvP loot share paid into the treasury
  "port_upkeep", // the 4h tick's held-port upkeep debit (system actor)
  "port_levy", // the 4h tick's held-port protection levy credit (system actor, #358)
  // Roster
  "corp_founded",
  "member_joined",
  "member_left",
  "member_kicked",
  "member_promoted",
  "member_demoted",
  "leadership_transferred",
  "invite_sent",
  "request_approved",
  "request_rejected",
  // Governance
  "policies_updated",
  "join_policy_changed",
  "notice_updated",
  "banner_changed",
  // Holdings
  "port_fortified", // a member bought garrison fighters for a held port from their own wallet (#363)
] as const;

export type CorpLedgerAction = (typeof CORP_LEDGER_ACTIONS)[number];

/**
 * The subset that exists ONLY to move credits — these rows always carry a
 * non-null `amount` (the DB CHECK enforces it). `banner_changed` also debits
 * the treasury, but its fee is optional (§9's free first flip), so it stays a
 * governance action carrying an optional amount. Treat "moved the treasury"
 * as `amount !== null`, not as membership of this list.
 */
export const CORP_LEDGER_BANK_ACTIONS = [
  "bank_deposit",
  "bank_withdraw",
  "fleet_loot",
  "port_upkeep",
  "port_levy",
] as const satisfies readonly CorpLedgerAction[];

export function isCorpLedgerBankAction(action: string): boolean {
  return (CORP_LEDGER_BANK_ACTIONS as readonly string[]).includes(action);
}
