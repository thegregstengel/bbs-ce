/**
 * Corp ledger phrasing (gap #27).
 *
 * The server stores WHAT happened (action + actor + target + amount + a small
 * detail blob); the client is the only place that turns it into a sentence.
 * Every action in @bbs/domain's CORP_LEDGER_ACTIONS has a line here, and the
 * fallback never renders a raw enum at a player — an unknown action reads as
 * a neutral "did something" rather than `join_policy_changed`.
 */

export interface CorpLedgerEntry {
  id: number;
  action: string;
  actorPlayerId: string | null;
  actorHandle: string | null;
  amount: number | null;
  targetPlayerId: string | null;
  targetHandle: string | null;
  detail: Record<string, any>;
  at: string;
}

const JOIN_POLICY_WORDS: Record<string, string> = {
  open: 'open to all',
  request: 'request to join',
  invite: 'invite only',
};

const credits = (n: number) => `${Math.abs(n).toLocaleString()} credits`;

/** The sentence shown in the Activity feed. Actor is rendered separately. */
export function describeCorpLedgerEntry(entry: CorpLedgerEntry): string {
  const target = entry.targetHandle ?? 'a captain';
  const d = entry.detail ?? {};
  switch (entry.action) {
    case 'bank_deposit':
      return `deposited ${credits(entry.amount ?? 0)}`;
    case 'bank_withdraw':
      return `withdrew ${credits(entry.amount ?? 0)}`;
    case 'fleet_loot':
      return `brought back ${credits(entry.amount ?? 0)} in loot from ${target}`;
    case 'port_upkeep':
      return `Upkeep on ${d.portName ?? 'a held port'} cost ${credits(entry.amount ?? 0)}`;
    case 'port_levy':
      return `${d.portName ?? 'A held port'} paid ${credits(entry.amount ?? 0)} in protection levy`;
    case 'port_fortified':
      return `fortified ${d.portName ?? 'a held port'} with ${Number(d.fighters ?? 0).toLocaleString()} fighters (${credits(Number(d.cost ?? 0))})`;
    case 'corp_founded':
      return 'founded the corporation';
    case 'member_joined':
      return d.via === 'invite' ? 'joined on an invitation' : 'joined the corporation';
    case 'member_left':
      return 'left the corporation';
    case 'member_kicked':
      return `removed ${target} from the corporation`;
    case 'member_promoted':
      return `promoted ${target} to Officer`;
    case 'member_demoted':
      return `demoted ${target} to Member`;
    case 'leadership_transferred':
      return `handed leadership to ${target}`;
    case 'invite_sent':
      return `invited ${target}`;
    case 'request_approved':
      return `approved ${target}'s request to join`;
    case 'request_rejected':
      return `declined ${target}'s request to join`;
    case 'policies_updated':
      return 'changed the corporation policies';
    case 'join_policy_changed':
      return `set the join policy to ${JOIN_POLICY_WORDS[String(d.to)] ?? String(d.to ?? 'something new')}`;
    case 'notice_updated':
      return d.cleared ? 'cleared the corporation notice' : 'updated the corporation notice';
    case 'banner_changed': {
      const to = String(d.to ?? 'a new banner');
      const fee = entry.amount ? ` (${credits(entry.amount)} from the treasury)` : '';
      return `raised the ${to.charAt(0).toUpperCase()}${to.slice(1)} banner${fee}`;
    }
    default:
      return 'took an action';
  }
}

/** System rows (the upkeep tick) have no actor and read as a full sentence. */
export function corpLedgerActorLabel(entry: CorpLedgerEntry): string | null {
  return entry.actorHandle ?? null;
}

/** Signed treasury delta for the +/- colouring; null = this row moved no credits. */
export function corpLedgerAmountSign(entry: CorpLedgerEntry): 'in' | 'out' | null {
  if (entry.amount === null || entry.amount === 0) return null;
  return entry.amount > 0 ? 'in' : 'out';
}
