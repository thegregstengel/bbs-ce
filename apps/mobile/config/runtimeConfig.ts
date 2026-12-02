/**
 * Runtime settings — what a page can be told at LOAD time rather than at
 * bundle time (self-contained container plan §5.1).
 *
 * A self-hosted image serves `/bbs-config.js` before the bundle:
 *
 *   window.__BBS__ = { selfHosted: true, authMode: "local", version: "3.2.0",
 *                      firebase: null }   // or the sysop's Firebase web config
 *
 * The hosted web build and the Android app never have `__BBS__`: no script
 * sets it, so every getter here returns the default, and the defaults are
 * exactly what the code did before this module existed (Firebase accounts,
 * the API URL and Firebase config inlined from `EXPO_PUBLIC_*`).
 *
 * Reading is defensive on purpose. The object comes from a file a sysop's
 * server writes; a wrong type in one field must not take the page down with a
 * TypeError three modules away. Anything unusable is ignored, with one
 * console warning that names the field.
 *
 * No imports: this module is loaded by the API transport and by the Firebase
 * config, on every platform, before anything else.
 */

export type AuthMode = "firebase" | "local";

/** A Firebase web app config, as the Firebase console prints it. */
export interface RuntimeFirebaseConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  messagingSenderId: string;
  appId: string;
  /** reCAPTCHA Enterprise site key for App Check. Absent = App Check is skipped. */
  recaptchaSiteKey?: string;
}

export interface RuntimeSettings {
  /** True only on a self-hosted BBS: the API is the page's own origin. */
  selfHosted: boolean;
  /** Which account system the server runs. Unset means Firebase. */
  authMode: AuthMode;
  /** The server's version, when it says. */
  version: string | null;
  /** A Firebase web config supplied at runtime, or null to use the build's. */
  firebase: RuntimeFirebaseConfig | null;
}

/** What every hosted and Android build gets: today's behaviour. */
export const DEFAULT_RUNTIME_SETTINGS: RuntimeSettings = Object.freeze({
  selfHosted: false,
  authMode: "firebase",
  version: null,
  firebase: null,
});

const FIREBASE_REQUIRED = ["apiKey", "authDomain", "projectId", "messagingSenderId", "appId"] as const;

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function parseFirebase(raw: unknown, warn: (message: string) => void): RuntimeFirebaseConfig | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    warn("firebase is not an object; ignored");
    return null;
  }
  const source = raw as Record<string, unknown>;
  const missing = FIREBASE_REQUIRED.filter((key) => !nonEmptyString(source[key]));
  if (missing.length > 0) {
    // All or nothing: half a config would initialise Firebase against the
    // wrong project or fail somewhere far less readable than here.
    warn(`firebase is missing ${missing.join(", ")}; ignored`);
    return null;
  }
  const config: RuntimeFirebaseConfig = {
    apiKey: source.apiKey as string,
    authDomain: source.authDomain as string,
    projectId: source.projectId as string,
    messagingSenderId: source.messagingSenderId as string,
    appId: source.appId as string,
  };
  if (nonEmptyString(source.recaptchaSiteKey)) config.recaptchaSiteKey = source.recaptchaSiteKey;
  else if (source.recaptchaSiteKey !== undefined && source.recaptchaSiteKey !== null) {
    warn("firebase.recaptchaSiteKey is not a string; ignored");
  }
  return config;
}

/**
 * Turn whatever `globalThis.__BBS__` holds into settings. Pure; never throws.
 * `undefined` (no script ran) is the normal case and is silent.
 */
export function parseRuntimeSettings(
  raw: unknown,
  warn: (message: string) => void = () => {},
): RuntimeSettings {
  if (raw === undefined) return DEFAULT_RUNTIME_SETTINGS;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    warn("__BBS__ is not an object; ignored");
    return DEFAULT_RUNTIME_SETTINGS;
  }
  const source = raw as Record<string, unknown>;

  // Only the literal `true` turns self-hosting on. "true", 1 or {} would
  // otherwise move the API to the page's origin on a typo.
  let selfHosted = false;
  if (source.selfHosted === true) selfHosted = true;
  else if (source.selfHosted !== undefined && source.selfHosted !== false) {
    warn("selfHosted is not a boolean; treated as false");
  }

  let authMode: AuthMode = "firebase";
  if (source.authMode === "local" || source.authMode === "firebase") authMode = source.authMode;
  else if (source.authMode !== undefined && source.authMode !== null) {
    warn(`authMode ${JSON.stringify(source.authMode)} is not "firebase" or "local"; treated as "firebase"`);
  }

  let version: string | null = null;
  if (nonEmptyString(source.version)) version = source.version;
  else if (source.version !== undefined && source.version !== null) {
    warn("version is not a string; ignored");
  }

  return {
    selfHosted,
    authMode,
    version,
    firebase: parseFirebase(source.firebase, warn),
  };
}

let cached: RuntimeSettings | null = null;

/**
 * The page's runtime settings. Read once: `/bbs-config.js` runs before the
 * bundle, so the value cannot change after the first read.
 */
export function getRuntimeSettings(): RuntimeSettings {
  if (cached === null) {
    let raw: unknown;
    try {
      raw = (globalThis as { __BBS__?: unknown }).__BBS__;
    } catch {
      raw = undefined;
    }
    cached = parseRuntimeSettings(raw, (message) => console.warn(`[runtime-settings] ${message}`));
  }
  return cached;
}

/** Test seam: forget the cached read. */
export function resetRuntimeSettingsForTests(): void {
  cached = null;
}

export function isSelfHosted(): boolean {
  return getRuntimeSettings().selfHosted;
}

export function getAuthMode(): AuthMode {
  return getRuntimeSettings().authMode;
}

/** The server's version when it said, else null (callers keep their own source). */
export function getRuntimeVersion(): string | null {
  return getRuntimeSettings().version;
}

/** A Firebase web config supplied at runtime, else null (use the build's). */
export function getRuntimeFirebaseConfig(): RuntimeFirebaseConfig | null {
  return getRuntimeSettings().firebase;
}
