/**
 * The applicant's view of a join request derives from the SERVER's
 * `myRequest` (corps.list), never from device storage. These pin the
 * label/prompt matrix — in particular that a pending request's "Check
 * Status" is a refresh (`check`), not a second corps.join, and that a
 * declined request says so and re-files only through an explicit
 * "Request Again".
 */
import { corpBrowseStatus, corpJoinButtonLabel, corpJoinPrompt } from '../corpBrowse';

const base = { name: 'Void Runners', joinPolicy: 'request', hasOpenings: true, alignment: 'Federation' } as const;

describe('corpBrowseStatus', () => {
  it('reads the server request state ahead of the door policy', () => {
    expect(corpBrowseStatus({ ...base, myRequest: null })).toEqual({ label: 'Request', tone: 'request' });
    expect(corpBrowseStatus({ ...base, myRequest: 'pending' })).toEqual({ label: 'Pending', tone: 'pending' });
    expect(corpBrowseStatus({ ...base, myRequest: 'rejected' })).toEqual({ label: 'Declined', tone: 'declined' });
  });

  it('a full corp is Full whatever the viewer asked', () => {
    expect(corpBrowseStatus({ ...base, hasOpenings: false, myRequest: 'pending' }).label).toBe('Full');
  });

  it('door policies without a request', () => {
    expect(corpBrowseStatus({ ...base, joinPolicy: 'open' }).label).toBe('Open');
    expect(corpBrowseStatus({ ...base, joinPolicy: 'invite' }).label).toBe('Invite');
    // A missing field (older wire) reads as "no request", never as pending.
    expect(corpBrowseStatus({ ...base })).toEqual({ label: 'Request', tone: 'request' });
  });
});

describe('corpJoinPrompt', () => {
  it('a pending request checks status — it does NOT re-file', () => {
    const p = corpJoinPrompt({ ...base, myRequest: 'pending' });
    expect(p.action).toBe('check');
    expect(p.confirmText).toBe('Check Status');
    expect(p.title).toBe('Request Pending');
  });

  it('a declined request says so and re-files only as an explicit Request Again', () => {
    const p = corpJoinPrompt({ ...base, myRequest: 'rejected' });
    expect(p.action).toBe('requestAgain');
    expect(p.title).toBe('Request Declined');
    expect(p.message).toContain('declined your request');
    expect(p.confirmText).toBe('Request Again');
  });

  it('no request yet → Send Request', () => {
    expect(corpJoinPrompt({ ...base, myRequest: null })).toMatchObject({ action: 'request', confirmText: 'Send Request' });
  });

  it('open and invite doors join outright (the request state is irrelevant)', () => {
    expect(corpJoinPrompt({ ...base, joinPolicy: 'open', myRequest: 'rejected' })).toMatchObject({
      action: 'join',
      message: 'Join Void Runners (Federation)?',
    });
    expect(corpJoinPrompt({ ...base, joinPolicy: 'invite' })).toMatchObject({ action: 'join' });
  });
});

describe('corpJoinButtonLabel', () => {
  it('names the state on the profile modal button', () => {
    expect(corpJoinButtonLabel({ ...base, myRequest: null })).toBe('Request to Join');
    expect(corpJoinButtonLabel({ ...base, myRequest: 'pending' })).toBe('Request Pending');
    expect(corpJoinButtonLabel({ ...base, myRequest: 'rejected' })).toBe('Request Again');
    expect(corpJoinButtonLabel({ ...base, joinPolicy: 'open' })).toBe('Join');
    expect(corpJoinButtonLabel({ ...base, hasOpenings: false })).toBe('Full');
  });
});
