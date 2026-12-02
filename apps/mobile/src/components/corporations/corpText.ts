import type { CorpJoinPolicy } from '../../types/game';

/** Corps copy shared by the discovery + member views (3.0 E3). */

export const JOIN_POLICY_LABELS: Record<CorpJoinPolicy, string> = {
  open: 'Open',
  request: 'Request',
  invite: 'Invite',
};

export const JOIN_POLICY_DESCRIPTIONS: Record<CorpJoinPolicy, string> = {
  open: 'Anyone can join instantly.',
  request: 'Players submit a request; a Leader or Officer must approve it.',
  invite: 'Players can only join when invited by a Leader or Officer.',
};

/**
 * Corp alignment spec — what the banner actually buys, in one sentence each.
 * Deliberately says what it does NOT do: the banner gates belonging and
 * territory, never a member's own numbers (§5.4).
 */
export const BANNER_MEANING: Record<string, string> = {
  Federation:
    'Flies with the Federation: refuses recruits whose record is hostile to it, may not hold pirate ports, and sustains one extra port.',
  Pirate:
    'Flies the black: refuses recruits whose record is lawful, may not hold Federation ports, and sustains one extra port.',
  Independent: 'Flies for itself: takes all comers, may hold any port it can capture, and pays nothing to change.',
};
