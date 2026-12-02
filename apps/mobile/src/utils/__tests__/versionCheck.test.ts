import { compareVersions, isVersionBelowMinimum, shouldForceUpdate } from '../versionCheck';

describe('compareVersions', () => {
  it('returns 0 for equal versions', () => {
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareVersions('2.3.4', '2.3.4')).toBe(0);
  });

  it('returns -1 when first version is lower', () => {
    expect(compareVersions('1.0.0', '2.0.0')).toBe(-1);
    expect(compareVersions('1.0.0', '1.1.0')).toBe(-1);
    expect(compareVersions('1.0.0', '1.0.1')).toBe(-1);
    expect(compareVersions('1.9.6', '2.0.0')).toBe(-1);
  });

  it('returns 1 when first version is higher', () => {
    expect(compareVersions('2.0.0', '1.0.0')).toBe(1);
    expect(compareVersions('1.1.0', '1.0.0')).toBe(1);
    expect(compareVersions('1.0.1', '1.0.0')).toBe(1);
    expect(compareVersions('2.0.0', '1.9.6')).toBe(1);
  });

  it('handles versions with different segment counts', () => {
    expect(compareVersions('1.0', '1.0.0')).toBe(0);
    expect(compareVersions('1.0', '1.0.1')).toBe(-1);
    expect(compareVersions('1.0.1', '1.0')).toBe(1);
  });

  it('handles major version differences', () => {
    expect(compareVersions('1.9.9', '2.0.0')).toBe(-1);
    expect(compareVersions('10.0.0', '9.9.9')).toBe(1);
  });
});

describe('isVersionBelowMinimum', () => {
  it('returns true when current is below minimum', () => {
    expect(isVersionBelowMinimum('1.9.5', '1.9.6')).toBe(true);
    expect(isVersionBelowMinimum('1.0.0', '2.0.0')).toBe(true);
  });

  it('returns false when current equals minimum', () => {
    expect(isVersionBelowMinimum('1.9.6', '1.9.6')).toBe(false);
  });

  it('returns false when current is above minimum', () => {
    expect(isVersionBelowMinimum('2.0.0', '1.9.6')).toBe(false);
    expect(isVersionBelowMinimum('1.9.7', '1.9.6')).toBe(false);
  });
});

/**
 * The force-update gate (gap inventory #17). It ships INERT and must stay
 * that way until an operator deliberately raises the threshold — so the
 * interesting assertions here are all the ways it declines to gate.
 */
describe('shouldForceUpdate', () => {
  const client = { version: '2.0.13', versionCode: 157 };

  it('is inert at the shipped default config', () => {
    expect(shouldForceUpdate({ minVersion: '0.0.0', minVersionCode: 0 }, client)).toBe(false);
  });

  it('gates when an operator arms it above the client', () => {
    expect(shouldForceUpdate({ minVersion: '2.1.0', minVersionCode: 0 }, client)).toBe(true);
    expect(shouldForceUpdate({ minVersion: '0.0.0', minVersionCode: 200 }, client)).toBe(true);
  });

  it('lets equal and newer builds through', () => {
    expect(shouldForceUpdate({ minVersion: '2.0.13', minVersionCode: 157 }, client)).toBe(false);
    expect(shouldForceUpdate({ minVersion: '1.9.0', minVersionCode: 100 }, client)).toBe(false);
  });

  it('FAILS OPEN on a missing or malformed gate', () => {
    expect(shouldForceUpdate(null, client)).toBe(false);
    expect(shouldForceUpdate(undefined, client)).toBe(false);
    expect(shouldForceUpdate({}, client)).toBe(false);
    expect(shouldForceUpdate({ minVersion: 'banana' }, client)).toBe(false);
    expect(shouldForceUpdate({ minVersion: 'v9.9.9' }, client)).toBe(false);
    expect(shouldForceUpdate({ minVersion: null, minVersionCode: null }, client)).toBe(false);
    expect(shouldForceUpdate({ minVersionCode: Number.NaN }, client)).toBe(false);
  });

  it('FAILS OPEN when the client cannot report its own version', () => {
    expect(shouldForceUpdate({ minVersion: '9.9.9' }, { version: '', versionCode: null })).toBe(false);
    expect(shouldForceUpdate({ minVersion: '9.9.9' }, { version: 'unknown' })).toBe(false);
    // Web has no versionCode: a code-only gate must not lock the web build out.
    expect(shouldForceUpdate({ minVersionCode: 999 }, { version: '2.0.13', versionCode: null })).toBe(false);
  });
});
