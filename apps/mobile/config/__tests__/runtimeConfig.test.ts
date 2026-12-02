/**
 * Runtime settings (`window.__BBS__`, self-contained container plan §5.1).
 *
 * The property that matters most is the first one: with no `__BBS__` — every
 * hosted web build and every Android build — the settings are the defaults,
 * and the defaults are what the code did before runtime settings existed.
 * The rest pins that a self-hosted server's values are honoured and that a
 * malformed object degrades field by field instead of throwing.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_RUNTIME_SETTINGS,
  getAuthMode,
  getRuntimeFirebaseConfig,
  getRuntimeSettings,
  getRuntimeVersion,
  isSelfHosted,
  parseRuntimeSettings,
  resetRuntimeSettingsForTests,
} from "../runtimeConfig";

const FIREBASE = {
  apiKey: "k",
  authDomain: "example.firebaseapp.com",
  projectId: "example",
  messagingSenderId: "123",
  appId: "1:123:web:abc",
};

function setGlobal(value: unknown): void {
  (globalThis as { __BBS__?: unknown }).__BBS__ = value;
  resetRuntimeSettingsForTests();
}

afterEach(() => {
  delete (globalThis as { __BBS__?: unknown }).__BBS__;
  resetRuntimeSettingsForTests();
  vi.restoreAllMocks();
});

describe("absent — hosted web and Android", () => {
  it("returns the defaults: not self-hosted, Firebase accounts, no runtime Firebase config", () => {
    expect(parseRuntimeSettings(undefined)).toEqual({
      selfHosted: false,
      authMode: "firebase",
      version: null,
      firebase: null,
    });
    expect(parseRuntimeSettings(undefined)).toBe(DEFAULT_RUNTIME_SETTINGS);
  });

  it("the getters read globalThis and say the same, without a warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    resetRuntimeSettingsForTests();
    expect(isSelfHosted()).toBe(false);
    expect(getAuthMode()).toBe("firebase");
    expect(getRuntimeVersion()).toBeNull();
    expect(getRuntimeFirebaseConfig()).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("present — a self-hosted server's /bbs-config.js", () => {
  it("local accounts: the plan's example object", () => {
    setGlobal({ selfHosted: true, authMode: "local", version: "3.2.0", firebase: null });
    expect(getRuntimeSettings()).toEqual({
      selfHosted: true,
      authMode: "local",
      version: "3.2.0",
      firebase: null,
    });
  });

  it("bring-your-own Firebase: the config is carried through, with its App Check key", () => {
    setGlobal({ selfHosted: true, authMode: "firebase", firebase: { ...FIREBASE, recaptchaSiteKey: "site-key" } });
    expect(isSelfHosted()).toBe(true);
    expect(getAuthMode()).toBe("firebase");
    expect(getRuntimeFirebaseConfig()).toEqual({ ...FIREBASE, recaptchaSiteKey: "site-key" });
  });

  it("every field is optional", () => {
    expect(parseRuntimeSettings({})).toEqual(DEFAULT_RUNTIME_SETTINGS);
    expect(parseRuntimeSettings({ selfHosted: true })).toEqual({ ...DEFAULT_RUNTIME_SETTINGS, selfHosted: true });
  });

  it("is read once — the script runs before the bundle and cannot change afterwards", () => {
    setGlobal({ selfHosted: true });
    expect(isSelfHosted()).toBe(true);
    (globalThis as { __BBS__?: unknown }).__BBS__ = { selfHosted: false };
    expect(isSelfHosted()).toBe(true);
  });
});

describe("malformed — never throws, never half-applies", () => {
  it.each([null, "local", 42, true, [], () => {}])("a non-object (%s) is ignored whole", (raw) => {
    const warnings: string[] = [];
    expect(parseRuntimeSettings(raw, (m) => warnings.push(m))).toEqual(DEFAULT_RUNTIME_SETTINGS);
    expect(warnings).toHaveLength(1);
  });

  it("selfHosted must be the literal true — a truthy typo does not move the API", () => {
    for (const value of ["true", 1, {}, "yes"]) {
      const warnings: string[] = [];
      expect(parseRuntimeSettings({ selfHosted: value }, (m) => warnings.push(m)).selfHosted).toBe(false);
      expect(warnings).toHaveLength(1);
    }
    expect(parseRuntimeSettings({ selfHosted: false }).selfHosted).toBe(false);
  });

  it("an unknown authMode falls back to firebase and says so", () => {
    const warnings: string[] = [];
    expect(parseRuntimeSettings({ authMode: "LOCAL" }, (m) => warnings.push(m)).authMode).toBe("firebase");
    expect(parseRuntimeSettings({ authMode: 7 }, (m) => warnings.push(m)).authMode).toBe("firebase");
    expect(warnings).toHaveLength(2);
  });

  it("a wrong-typed version is dropped", () => {
    expect(parseRuntimeSettings({ version: 3.2 }).version).toBeNull();
    expect(parseRuntimeSettings({ version: "" }).version).toBeNull();
  });

  it("a Firebase config missing a field is dropped whole, naming what is missing", () => {
    const warnings: string[] = [];
    const { appId: _appId, ...partial } = FIREBASE;
    expect(parseRuntimeSettings({ firebase: partial }, (m) => warnings.push(m)).firebase).toBeNull();
    expect(warnings[0]).toContain("appId");
    expect(parseRuntimeSettings({ firebase: "nope" }).firebase).toBeNull();
    expect(parseRuntimeSettings({ firebase: [] }).firebase).toBeNull();
    expect(parseRuntimeSettings({ firebase: { ...FIREBASE, apiKey: 12 } }).firebase).toBeNull();
  });

  it("a bad recaptchaSiteKey drops only the key", () => {
    expect(parseRuntimeSettings({ firebase: { ...FIREBASE, recaptchaSiteKey: 5 } }).firebase).toEqual(FIREBASE);
  });

  it("one bad field does not discard the good ones", () => {
    expect(parseRuntimeSettings({ selfHosted: true, authMode: "local", version: {}, firebase: 3 })).toEqual({
      selfHosted: true,
      authMode: "local",
      version: null,
      firebase: null,
    });
  });

  it("the getters warn on the console once and keep working", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    setGlobal("garbage");
    expect(isSelfHosted()).toBe(false);
    expect(getAuthMode()).toBe("firebase");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("a getter that throws on access is treated as absent", () => {
    Object.defineProperty(globalThis, "__BBS__", {
      configurable: true,
      get() {
        throw new Error("boom");
      },
    });
    resetRuntimeSettingsForTests();
    expect(getRuntimeSettings()).toEqual(DEFAULT_RUNTIME_SETTINGS);
  });
});
