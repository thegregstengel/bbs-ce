/**
 * Compare two semver version strings (e.g. "1.9.6" vs "2.0.0").
 * Returns:
 *  -1 if a < b
 *   0 if a === b
 *   1 if a > b
 */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const partsA = a.split('.').map(Number);
  const partsB = b.split('.').map(Number);

  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    const numA = partsA[i] || 0;
    const numB = partsB[i] || 0;
    if (numA < numB) return -1;
    if (numA > numB) return 1;
  }

  return 0;
}

/**
 * Check if the current version is below the required minimum version.
 * Returns true if currentVersion < minVersion.
 */
export function isVersionBelowMinimum(currentVersion: string, minVersion: string): boolean {
  return compareVersions(currentVersion, minVersion) < 0;
}

/** What `player.me` publishes (contracts `platformStatus`) — all optional here on purpose. */
export interface PlatformGateInput {
  minVersion?: string | null;
  minVersionCode?: number | null;
}

/** What this build knows about itself. `versionCode` is Android-only. */
export interface ClientVersion {
  version?: string | null;
  versionCode?: number | null;
}

const SEMVER_RE = /^\d+(\.\d+){0,2}$/;

/**
 * THE force-update decision (gap inventory #17). Deliberately written to
 * FAIL OPEN at every branch — a missing block, a null, a version string the
 * regex doesn't like, a server that predates the feature: all of them mean
 * "let the player in". The only way this returns true is a well-formed
 * threshold that a well-formed current version is genuinely below.
 *
 * The shipped default threshold is `0.0.0` / `0`, so until an operator
 * raises it nobody is gated — the gate ships armed-with-nothing.
 */
export function shouldForceUpdate(gate: PlatformGateInput | null | undefined, client: ClientVersion): boolean {
  if (!gate || typeof gate !== 'object') return false;

  const min = gate.minVersion;
  if (typeof min === 'string' && SEMVER_RE.test(min.trim()) && min.trim() !== '0.0.0') {
    const current = client.version;
    // No readable current version = no verdict. Never lock out a build that
    // simply failed to report itself.
    if (typeof current === 'string' && SEMVER_RE.test(current.trim())) {
      if (isVersionBelowMinimum(current.trim(), min.trim())) return true;
    }
  }

  const minCode = gate.minVersionCode;
  const currentCode = client.versionCode;
  if (
    typeof minCode === 'number' &&
    Number.isFinite(minCode) &&
    minCode > 0 &&
    typeof currentCode === 'number' &&
    Number.isFinite(currentCode) &&
    currentCode > 0
  ) {
    if (currentCode < minCode) return true;
  }

  return false;
}
