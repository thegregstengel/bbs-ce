/**
 * What the built-in-accounts forms check before asking the server
 * (screens/local/validation.ts) — and that the words match the server's.
 */
import { describe, expect, it } from "vitest";
import { takePendingCaptainName, setPendingCaptainName } from "../pendingCaptain";
import {
  DEFAULT_ACCOUNT_LIMITS,
  checkCaptainName,
  checkLoginName,
  checkNewPassword,
  limitsFromMethods,
} from "../validation";

const LIMITS = DEFAULT_ACCOUNT_LIMITS;

describe("limits", () => {
  it("default to the contract's numbers", () => {
    expect(DEFAULT_ACCOUNT_LIMITS).toEqual({
      signUp: true,
      loginName: { minLength: 3, maxLength: 24 },
      password: { minLength: 10, maxLength: 200 },
    });
  });

  it("come from auth.methods when it answers", () => {
    expect(
      limitsFromMethods({
        signUp: false,
        loginName: { minLength: 4, maxLength: 16 },
        password: { minLength: 12, maxLength: 100 },
        refreshTransports: ["cookie"],
      }),
    ).toEqual({ signUp: false, loginName: { minLength: 4, maxLength: 16 }, password: { minLength: 12, maxLength: 100 } });
  });

  it("fall back, field by field, on anything unusable", () => {
    expect(limitsFromMethods(null)).toBe(DEFAULT_ACCOUNT_LIMITS);
    expect(limitsFromMethods("local")).toBe(DEFAULT_ACCOUNT_LIMITS);
    expect(limitsFromMethods({ loginName: { minLength: "3" }, password: { minLength: 20, maxLength: 5 } })).toEqual(DEFAULT_ACCOUNT_LIMITS);
    // Only a literal `false` closes sign-up.
    expect(limitsFromMethods({ signUp: "no" }).signUp).toBe(true);
  });
});

describe("login name", () => {
  it("is trimmed and lower-cased, as the server stores it", () => {
    expect(checkLoginName("  Reynolds_42 ", LIMITS)).toEqual({ ok: true, value: "reynolds_42" });
    expect(checkLoginName("mal-r", LIMITS)).toEqual({ ok: true, value: "mal-r" });
  });

  it.each(["ab", "a".repeat(25), "mal reynolds", "mal@serenity", "málcolm", "mal.r"])("refuses %j with the server's sentence", (raw) => {
    expect(checkLoginName(raw, LIMITS)).toEqual({
      ok: false,
      message: 'Login name must be 3-24 characters: letters, digits, "_" or "-".',
    });
  });

  it("asks for one when empty", () => {
    expect(checkLoginName("   ", LIMITS)).toEqual({ ok: false, message: "Choose a login name." });
  });

  it("uses the server's lengths when they are stricter", () => {
    const strict = { ...LIMITS, loginName: { minLength: 5, maxLength: 8 } };
    expect(checkLoginName("mal", strict).ok).toBe(false);
    expect(checkLoginName("malcolm", strict).ok).toBe(true);
    expect(checkLoginName("malcolmreynolds", strict).ok).toBe(false);
  });
});

describe("new password", () => {
  it("accepts a long-enough password typed the same twice — no composition rules", () => {
    expect(checkNewPassword("aaaaaaaaaa", "aaaaaaaaaa", LIMITS)).toEqual({ ok: true, value: "aaaaaaaaaa" });
    expect(checkNewPassword("correct horse battery", "correct horse battery", LIMITS).ok).toBe(true);
  });

  it("counts characters as a person does (an emoji is one)", () => {
    expect(checkNewPassword("🚀".repeat(10), "🚀".repeat(10), LIMITS).ok).toBe(true);
    expect(checkNewPassword("🚀".repeat(9), "🚀".repeat(9), LIMITS).ok).toBe(false);
  });

  it("refuses short and over-long ones with the server's sentence", () => {
    expect(checkNewPassword("short", "short", LIMITS)).toEqual({ ok: false, message: "Password must be 10-200 characters." });
    expect(checkNewPassword("x".repeat(201), "x".repeat(201), LIMITS).ok).toBe(false);
  });

  it("refuses a mismatch, and an empty one", () => {
    expect(checkNewPassword("long-enough-1", "long-enough-2", LIMITS)).toEqual({ ok: false, message: "The two passwords do not match." });
    expect(checkNewPassword("", "", LIMITS)).toEqual({ ok: false, message: "Choose a password." });
  });
});

describe("captain name", () => {
  it("returns the stored form (trimmed, inner spaces collapsed)", () => {
    expect(checkCaptainName("  Mal   Reynolds ")).toEqual({ ok: true, value: "Mal Reynolds" });
  });

  it("applies the game's handle rule, worded for a captain", () => {
    expect(checkCaptainName("Mal_Reynolds")).toEqual({ ok: false, message: "Captain name may only contain letters, numbers, and spaces" });
    expect(checkCaptainName("ab")).toEqual({ ok: false, message: "Captain name must be 3-20 characters" });
    expect(checkCaptainName("a".repeat(21)).ok).toBe(false);
    expect(checkCaptainName("  ")).toEqual({ ok: false, message: "Choose a captain name." });
  });
});

describe("the captain name carried from sign-up", () => {
  it("is handed over once", () => {
    setPendingCaptainName("Zoe");
    expect(takePendingCaptainName()).toBe("Zoe");
    expect(takePendingCaptainName()).toBeNull();
  });
});
