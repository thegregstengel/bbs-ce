/**
 * Gap #33 (substring captain search) + gap #35 (rename guards) — the pure
 * halves. The DB/tRPC halves live in apps/game's integration suites.
 */
import { describe, expect, it } from "vitest";
import { HANDLE_SEARCH_MIN_LENGTH, handleSearchPattern } from "../identity.js";
import {
  DEFAULT_HANDLE_RENAME_CONFIG,
  DEFAULT_META_SOCIAL_CONFIG,
  DEFAULT_PROFANITY_DENYLIST,
  handleRenameConfig,
  renameAvailableAt,
  validateMetaSocialConfig,
  validateRename,
  validateName,
} from "../social.js";

describe("handleSearchPattern (gap #33)", () => {
  it("is a SUBSTRING pattern — the regression v1 never had", () => {
    // The whole bug: "smug" must find "The Smuggler".
    expect(handleSearchPattern("smug")).toBe("%smug%");
    expect(handleSearchPattern("  Smug  ")).toBe("%Smug%");
  });

  it("returns null below the min length instead of matching the roster", () => {
    expect(handleSearchPattern("a")).toBeNull();
    expect(handleSearchPattern("   ")).toBeNull();
    expect(handleSearchPattern("ab")).toBe("%ab%");
    expect(HANDLE_SEARCH_MIN_LENGTH).toBe(2);
  });

  it("escapes BOTH LIKE metacharacters, not just %", () => {
    // The shipped code stripped `%` and left `_` alone, so `a_c` matched `abc`.
    expect(handleSearchPattern("a_c")).toBe("%a\\_c%");
    expect(handleSearchPattern("50%")).toBe("%50\\%%");
    expect(handleSearchPattern("a\\b")).toBe("%a\\\\b%");
  });
});

describe("handleRenameConfig (gap #35)", () => {
  it("defaults in for a stored config with no rename block — no console paste", () => {
    expect(handleRenameConfig({})).toEqual(DEFAULT_HANDLE_RENAME_CONFIG);
    expect(handleRenameConfig({ rename: {} })).toEqual(DEFAULT_HANDLE_RENAME_CONFIG);
  });

  it("layers a PARTIAL console paste over the shipped defaults", () => {
    const merged = handleRenameConfig({ rename: { cooldownHours: 1 } });
    expect(merged.cooldownHours).toBe(1);
    expect(merged.enabled).toBe(true);
    expect(merged.announce).toBe(true);
  });

  it("validates through the accessor, so an absent block never blocks a galaxy", () => {
    expect(validateMetaSocialConfig({ profanityDenylist: [] })).toEqual([]);
    expect(validateMetaSocialConfig(DEFAULT_META_SOCIAL_CONFIG)).toEqual([]);
    const bad = validateMetaSocialConfig({ profanityDenylist: [], rename: { cooldownHours: -1 } });
    expect(bad.some((e) => e.includes("rename.cooldownHours"))).toBe(true);
  });
});

describe("validateName (M11 — the ONE screen for every player-chosen name)", () => {
  const list = DEFAULT_PROFANITY_DENYLIST;
  it("canonicalizes a clean name, refuses charset and profanity with distinct codes", () => {
    expect(validateName("  Han   Solo ", list)).toEqual({ ok: true, handle: "Han Solo" });
    expect(validateName("Bad\tTab", list)).toMatchObject({ ok: false, code: "INVALID" });
    expect(validateName("Big Bastard", list)).toMatchObject({ ok: false, code: "PROFANITY" });
    expect(validateName("Big Bastard", []).ok).toBe(true);
  });
  it("takes the corp bounds so a corp name is screened exactly like a handle", () => {
    expect(validateName("Shit Squad", list, { min: 3, max: 24, label: "Corporation name" })).toMatchObject({ code: "PROFANITY" });
    expect(validateName("Ab", list, { min: 3, max: 24, label: "Corporation name" })).toMatchObject({ code: "INVALID" });
  });
});

describe("validateRename (gap #35)", () => {
  const cfg = DEFAULT_HANDLE_RENAME_CONFIG;
  const list = DEFAULT_PROFANITY_DENYLIST;

  it("accepts a clean name and returns the canonical form", () => {
    expect(validateRename("  Han   Solo ", "Ace", list, cfg)).toEqual({ ok: true, handle: "Han Solo" });
  });

  it("screens profanity off the ONE shared denylist (the restored v1 guard)", () => {
    const r = validateRename("Big Bastard", "Ace", list, cfg);
    expect(r).toMatchObject({ ok: false, code: "PROFANITY" });
    // Same list corp chat/announcements use — pass an empty one and it clears.
    expect(validateRename("Big Bastard", "Ace", [], cfg).ok).toBe(true);
  });

  it("still enforces the charset/length rule (one copy: validateHandle)", () => {
    expect(validateRename("no!", "Ace", list, cfg)).toMatchObject({ ok: false, code: "INVALID" });
    expect(validateRename("ab", "Ace", list, cfg)).toMatchObject({ ok: false, code: "INVALID" });
  });

  it("treats a case/whitespace no-op as UNCHANGED so it cannot burn a cooldown", () => {
    expect(validateRename("ACE", "Ace", list, cfg)).toMatchObject({ ok: false, code: "UNCHANGED" });
    expect(validateRename("Han  Solo", "han solo", list, cfg)).toMatchObject({ ok: false, code: "UNCHANGED" });
  });

  it("honours the master switch", () => {
    expect(validateRename("Newname", "Ace", list, { ...cfg, enabled: false })).toMatchObject({
      ok: false,
      code: "DISABLED",
    });
  });
});

describe("renameAvailableAt (gap #35)", () => {
  it("is null for a first rename and for a zero cooldown", () => {
    expect(renameAvailableAt(null, DEFAULT_HANDLE_RENAME_CONFIG)).toBeNull();
    expect(renameAvailableAt(new Date(), { ...DEFAULT_HANDLE_RENAME_CONFIG, cooldownHours: 0 })).toBeNull();
  });

  it("adds the configured cooldown to the last change (injected clock, no ambient now)", () => {
    const last = new Date("2026-08-05T00:00:00.000Z");
    expect(renameAvailableAt(last, DEFAULT_HANDLE_RENAME_CONFIG)?.toISOString()).toBe("2026-08-06T00:00:00.000Z");
    expect(renameAvailableAt(last, { ...DEFAULT_HANDLE_RENAME_CONFIG, cooldownHours: 6 })?.toISOString()).toBe(
      "2026-08-05T06:00:00.000Z"
    );
  });
});
