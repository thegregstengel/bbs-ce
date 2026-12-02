import { describe, expect, it } from "vitest";
import { DEFAULT_CORP_POLICIES, canUseCorpGarrison, canUseCorpStorage, normalizePolicies } from "../corps.js";

describe("canUseCorpStorage (#408)", () => {
  it("rank always may — the same ladder as the bank and member construction", () => {
    const locked = normalizePolicies({ storage: { deposit: false, withdraw: false } });
    for (const role of ["leader", "officer"] as const) {
      expect(canUseCorpStorage(role, locked, "deposit")).toBe(true);
      expect(canUseCorpStorage(role, locked, "withdraw")).toBe(true);
    }
  });

  it("members obey the toggles: defaults are deposit yes, withdraw no", () => {
    expect(canUseCorpStorage("member", DEFAULT_CORP_POLICIES, "deposit")).toBe(true);
    expect(canUseCorpStorage("member", DEFAULT_CORP_POLICIES, "withdraw")).toBe(false);
    const open = normalizePolicies({ storage: { withdraw: true } });
    expect(canUseCorpStorage("member", open, "withdraw")).toBe(true);
    expect(canUseCorpStorage(null, open, "withdraw")).toBe(true);
    expect(canUseCorpStorage(null, DEFAULT_CORP_POLICIES, "withdraw")).toBe(false);
  });
});

describe("canUseCorpGarrison (#409)", () => {
  it("deploying is a gift: every corpmate may", () => {
    for (const role of ["leader", "officer", "member", null] as const) {
      expect(canUseCorpGarrison(role, DEFAULT_CORP_POLICIES, "deploy")).toBe(true);
    }
  });

  it("withdrawing needs rank or planet.build (planet-defense spec §7.4)", () => {
    expect(canUseCorpGarrison("leader", DEFAULT_CORP_POLICIES, "withdraw")).toBe(true);
    expect(canUseCorpGarrison("officer", DEFAULT_CORP_POLICIES, "withdraw")).toBe(true);
    expect(canUseCorpGarrison("member", DEFAULT_CORP_POLICIES, "withdraw")).toBe(false);
    expect(canUseCorpGarrison("member", normalizePolicies({ planet: { build: true } }), "withdraw")).toBe(true);
  });
});
