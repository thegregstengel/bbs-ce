/** Signup screening — the disposable-email blocklist (v1 `validateNewUser`, ported). */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_DISPOSABLE_EMAIL_DOMAINS,
  DEFAULT_SIGNUP_CONFIG,
  emailDomain,
  isDisposableEmail,
  validateSignupConfig,
  type SignupConfig,
} from "../signup.js";

describe("the blocklist", () => {
  it("carries v1's curated set", () => {
    expect(DEFAULT_DISPOSABLE_EMAIL_DOMAINS.length).toBe(46);
    expect(new Set(DEFAULT_DISPOSABLE_EMAIL_DOMAINS).size).toBe(DEFAULT_DISPOSABLE_EMAIL_DOMAINS.length);
    for (const d of ["mailinator.com", "guerrillamail.com", "10minutemail.com", "yopmail.com", "safetymail.info"]) {
      expect(DEFAULT_DISPOSABLE_EMAIL_DOMAINS).toContain(d);
    }
  });

  it("blocks a throwaway address and lets a real one through", () => {
    expect(isDisposableEmail("captain@mailinator.com")).toBe(true);
    expect(isDisposableEmail("captain@gmail.com")).toBe(false);
    expect(isDisposableEmail("pilot@gmail.com")).toBe(false);
  });

  it("is case- and whitespace-insensitive, and catches provider subdomains", () => {
    expect(isDisposableEmail("  Captain@MailInator.COM ")).toBe(true);
    expect(isDisposableEmail("captain@inbox.mailinator.com")).toBe(true);
    // Not a subdomain of a blocked provider — a lookalike must still pass.
    expect(isDisposableEmail("captain@notmailinator.com")).toBe(false);
  });

  it("treats an unparseable address as blocked (v1 rejected those too)", () => {
    expect(isDisposableEmail("no-at-sign")).toBe(true);
    expect(isDisposableEmail("@nolocal.com")).toBe(true);
    expect(isDisposableEmail("two@at@signs.com")).toBe(true);
  });

  it("extends and un-blocks without touching the shipped list", () => {
    const config: SignupConfig = {
      ...DEFAULT_SIGNUP_CONFIG,
      extraDisposableEmailDomains: ["burner-of-the-week.example"],
      allowedEmailDomains: ["mailinator.com"],
    };
    expect(isDisposableEmail("a@burner-of-the-week.example", config)).toBe(true);
    expect(isDisposableEmail("a@sub.burner-of-the-week.example", config)).toBe(true);
    // The escape hatch wins over the default list, subdomains included.
    expect(isDisposableEmail("a@mailinator.com", config)).toBe(false);
    expect(isDisposableEmail("a@inbox.mailinator.com", config)).toBe(false);
    // Everything else still screens.
    expect(isDisposableEmail("a@yopmail.com", config)).toBe(true);
  });
});

describe("emailDomain", () => {
  it("lower-cases the domain and rejects non-addresses", () => {
    expect(emailDomain("Captain@Example.COM")).toBe("example.com");
    expect(emailDomain("nope")).toBeNull();
    expect(emailDomain("@nope.com")).toBeNull();
    expect(emailDomain("nope@")).toBeNull();
  });
});

describe("config validation", () => {
  it("accepts the shipped defaults", () => {
    expect(validateSignupConfig(DEFAULT_SIGNUP_CONFIG)).toEqual([]);
  });

  it("rejects addresses, upper case, and dotless entries", () => {
    expect(validateSignupConfig({ disposableEmailDomains: ["a@b.com"] })).toHaveLength(1);
    expect(validateSignupConfig({ disposableEmailDomains: ["Mailinator.com"] })).toHaveLength(1);
    expect(validateSignupConfig({ disposableEmailDomains: ["localhost"] })).toHaveLength(1);
    expect(validateSignupConfig({ disposableEmailDomains: [], extraDisposableEmailDomains: [""] })).toHaveLength(1);
    expect(validateSignupConfig({ disposableEmailDomains: "nope" as unknown as string[] })).not.toEqual([]);
  });
});
