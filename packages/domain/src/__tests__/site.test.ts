/**
 * The `site` settings (site.ts): what a valid value is, and — the part that
 * matters most — that the invite code is in neither of the two projections
 * other people get to read.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_SITE_CONFIG,
  INVITE_CODE_REDACTED,
  OFFICIAL_SITE_INFO,
  mergeStoredSiteConfig,
  publicSiteInfo,
  redactSiteConfig,
  validateSiteConfig,
  type SiteConfig,
} from "../site.js";

const SITE: SiteConfig = {
  name: "Rusty Nebula BBS",
  sysopContact: "sysop on the forum",
  motd: "Welcome aboard.\nBe kind.",
  signUp: "code",
  inviteCode: "friends-of-the-nebula",
};

describe("defaults", () => {
  it("an unnamed BBS with open sign-up — built-in accounts as they were before the setting existed", () => {
    expect(DEFAULT_SITE_CONFIG).toEqual({ name: "", sysopContact: "", motd: "", signUp: "open", inviteCode: "" });
    expect(validateSiteConfig(DEFAULT_SITE_CONFIG)).toEqual([]);
    expect(mergeStoredSiteConfig({})).toEqual(DEFAULT_SITE_CONFIG);
  });

  it("a stored row may be partial: its fields win, the rest are the defaults", () => {
    expect(mergeStoredSiteConfig({ name: "Rusty Nebula BBS" })).toEqual({ ...DEFAULT_SITE_CONFIG, name: "Rusty Nebula BBS" });
    expect(validateSiteConfig(mergeStoredSiteConfig({ signUp: "closed" }))).toEqual([]);
  });
});

describe("validateSiteConfig", () => {
  const errorsFor = (patch: Record<string, unknown>) => validateSiteConfig({ ...SITE, ...patch } as SiteConfig);

  it("accepts a full value", () => {
    expect(validateSiteConfig(SITE)).toEqual([]);
  });

  it("text fields: strings, bounded, no control characters, no stray spaces", () => {
    expect(errorsFor({ name: "x".repeat(60) })).toEqual([]);
    expect(errorsFor({ name: "x".repeat(61) })).toEqual(["site: name must be at most 60 characters"]);
    expect(errorsFor({ sysopContact: "x".repeat(201) })).toEqual(["site: sysopContact must be at most 200 characters"]);
    expect(errorsFor({ motd: "x".repeat(501) })).toEqual(["site: motd must be at most 500 characters"]);
    expect(errorsFor({ name: 42 })).toEqual(["site: name must be a string"]);
    expect(errorsFor({ name: " padded " })).toEqual(["site: name must not start or end with a space"]);
    expect(errorsFor({ name: "two\nlines" })).toEqual(["site: name must not contain control characters"]);
    expect(errorsFor({ sysopContact: "bell\u0007" })).toEqual(["site: sysopContact must not contain control characters"]);
    // A message of the day may have line breaks, and nothing else of that kind.
    expect(errorsFor({ motd: "one\ntwo" })).toEqual([]);
    expect(errorsFor({ motd: "tab\there" })).toEqual(["site: motd must not contain control characters"]);
  });

  it("the sign-up policy is one of three words", () => {
    for (const signUp of ["open", "code", "closed"]) expect(errorsFor({ signUp })).toEqual([]);
    for (const signUp of ["invite", "OPEN", true, undefined]) {
      expect(errorsFor({ signUp })).toEqual(["site: signUp must be one of open, code, closed"]);
    }
  });

  it("the invite code: required with `code`, typeable, and allowed to wait unused under another policy", () => {
    expect(errorsFor({ signUp: "code", inviteCode: "" })).toEqual(['site: inviteCode is required when signUp is "code"']);
    expect(errorsFor({ signUp: "open", inviteCode: "" })).toEqual([]);
    expect(errorsFor({ signUp: "closed", inviteCode: "kept-for-later" })).toEqual([]);
    for (const inviteCode of ["short", "has a space", "x".repeat(65), "tab\tinside", "ünïcode-code"]) {
      expect(errorsFor({ inviteCode })).toEqual(["site: inviteCode must be 6-64 letters, digits or symbols, with no spaces"]);
    }
    expect(errorsFor({ inviteCode: 123456 })).toEqual(["site: inviteCode must be a string"]);
    expect(errorsFor({ inviteCode: "S3cr3t!-#42" })).toEqual([]);
  });

  it("something that is not an object is one error, not a throw", () => {
    for (const junk of [null, undefined, "site", 7, []]) expect(validateSiteConfig(junk as never)).toEqual(["site: config must be an object"]);
  });
});

describe("what other people may read", () => {
  it("publicSiteInfo: four fields, empty text as null — and never the invite code", () => {
    expect(publicSiteInfo(SITE)).toEqual({ name: "Rusty Nebula BBS", sysopContact: "sysop on the forum", motd: "Welcome aboard.\nBe kind.", signUp: "code" });
    expect(publicSiteInfo(DEFAULT_SITE_CONFIG)).toEqual({ name: null, sysopContact: null, motd: null, signUp: "open" });
    expect(Object.keys(publicSiteInfo(SITE)).sort()).toEqual(["motd", "name", "signUp", "sysopContact"]);
    expect(JSON.stringify(publicSiteInfo(SITE))).not.toContain(SITE.inviteCode);
    // A field added to the stored value later does not become public by itself.
    expect(publicSiteInfo({ ...SITE, somethingNew: "private" } as SiteConfig)).not.toHaveProperty("somethingNew");
  });

  it("the hosted game's answer is a fixed, frozen value", () => {
    expect(OFFICIAL_SITE_INFO).toEqual({ name: "Big Bang Smugglers", sysopContact: null, motd: null, signUp: "open" });
    expect(Object.isFrozen(OFFICIAL_SITE_INFO)).toBe(true);
  });

  it("redactSiteConfig: says that a code is set, not what it is; leaves everything else alone", () => {
    expect(redactSiteConfig(SITE)).toEqual({ ...SITE, inviteCode: INVITE_CODE_REDACTED });
    expect(JSON.stringify(redactSiteConfig(SITE))).not.toContain(SITE.inviteCode);
    // The original is not changed.
    expect(SITE.inviteCode).toBe("friends-of-the-nebula");
    // Nothing to hide: returned as it came.
    const noCode = { name: "Rusty Nebula BBS", inviteCode: "" };
    expect(redactSiteConfig(noCode)).toBe(noCode);
    for (const other of [null, undefined, "text", 7, ["friends-of-the-nebula"], { name: "x" }, { inviteCode: 42 }]) {
      expect(redactSiteConfig(other)).toBe(other);
    }
  });
});
