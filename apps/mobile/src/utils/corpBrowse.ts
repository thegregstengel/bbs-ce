/**
 * Corp browse — the applicant's side of a join request, derived from the
 * SERVER's `myRequest` (corps.list). It used to live in AsyncStorage: a
 * "Pending" flag written on file and never read back against the truth, so
 * a rejection was never felt and "Check Status" silently filed a fresh
 * request. Pure so the label/prompt matrix is unit-testable.
 */

/** Mirrors `corpRequestState` in @bbs/contracts (the RN bundle doesn't import contracts at runtime). */
export type CorpRequestState = 'pending' | 'rejected' | null;

export interface CorpBrowseSubject {
  name: string;
  joinPolicy: 'open' | 'request' | 'invite' | string;
  hasOpenings: boolean;
  myRequest?: CorpRequestState;
  /** Display alignment, quoted in the open-door prompt when present. */
  alignment?: string;
}

export type CorpBrowseTone = 'open' | 'request' | 'closed' | 'pending' | 'declined';

/** Browse-table Status cell. Openings first, then the viewer's own request, then the door policy. */
export function corpBrowseStatus(corp: CorpBrowseSubject): { label: string; tone: CorpBrowseTone } {
  if (!corp.hasOpenings) return { label: 'Full', tone: 'closed' };
  if (corp.myRequest === 'pending') return { label: 'Pending', tone: 'pending' };
  if (corp.myRequest === 'rejected') return { label: 'Declined', tone: 'declined' };
  switch (corp.joinPolicy) {
    case 'request':
      return { label: 'Request', tone: 'request' };
    case 'invite':
      return { label: 'Invite', tone: 'closed' };
    default:
      return { label: 'Open', tone: 'open' };
  }
}

/** The profile modal's primary button. */
export function corpJoinButtonLabel(corp: CorpBrowseSubject): string {
  if (!corp.hasOpenings) return 'Full';
  if (corp.joinPolicy !== 'request') return 'Join';
  if (corp.myRequest === 'pending') return 'Request Pending';
  if (corp.myRequest === 'rejected') return 'Request Again';
  return 'Request to Join';
}

/**
 * What tapping Join/Request does. `check` is the ONLY action that never
 * calls corps.join — it refreshes from the server and reports the state.
 */
export type CorpJoinAction = 'join' | 'request' | 'requestAgain' | 'check';

export interface CorpJoinPrompt {
  title: string;
  message: string;
  confirmText: string;
  action: CorpJoinAction;
}

export function corpJoinPrompt(corp: CorpBrowseSubject): CorpJoinPrompt {
  const policy = corp.joinPolicy || 'open';
  if (policy === 'request') {
    if (corp.myRequest === 'pending') {
      return {
        title: 'Request Pending',
        message: `Your request to join ${corp.name} is awaiting approval — an approval adds you automatically. Check its status now?`,
        confirmText: 'Check Status',
        action: 'check',
      };
    }
    if (corp.myRequest === 'rejected') {
      return {
        title: 'Request Declined',
        message: `${corp.name} declined your request to join. Send a new request for a Leader or Officer to review?`,
        confirmText: 'Request Again',
        action: 'requestAgain',
      };
    }
    return {
      title: 'Request to Join',
      message: `${corp.name} reviews join requests. Submit a request for a Leader or Officer to approve?`,
      confirmText: 'Send Request',
      action: 'request',
    };
  }
  if (policy === 'invite') {
    return {
      title: 'Join Corporation',
      message: `${corp.name} is invite-only. Joining only works if you have been invited. Try anyway?`,
      confirmText: 'Join',
      action: 'join',
    };
  }
  return {
    title: 'Join Corporation',
    message: `Join ${corp.name}${corp.alignment ? ` (${corp.alignment})` : ''}?`,
    confirmText: 'Join',
    action: 'join',
  };
}
