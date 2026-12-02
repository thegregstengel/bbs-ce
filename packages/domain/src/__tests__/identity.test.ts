/** Handle rules — parity with v1 validateDisplayName/normalizeDisplayName. */
import { describe, expect, it } from "vitest";
import { validateHandle, normalizeHandle, STARTER_SHIP, STARTING_SECTOR } from "../identity.js";

describe("validateHandle", () => {
  it("accepts 3-20 chars of letters, numbers, and spaces", () => {
    for (const name of ["Ace", "Han Solo", "Trader 99", "a".repeat(20)]) {
      expect(validateHandle(name)).toEqual({ ok: true, handle: name });
    }
  });

  it("canonicalizes whitespace (trim + collapse) before length checks", () => {
    expect(validateHandle("  Han   Solo  ")).toEqual({ ok: true, handle: "Han Solo" });
    // 2 chars after trim → too short even though the raw string is longer.
    expect(validateHandle("  ab  ").ok).toBe(false);
  });

  it("rejects out-of-bounds lengths and non-alphanumeric characters", () => {
    for (const bad of ["ab", "a".repeat(21), "bad!name", "naïve", "tab\tname", ""]) {
      expect(validateHandle(bad).ok).toBe(false);
    }
  });

  it("normalizeHandle matches the DB uniqueness key: lower(canonical handle)", () => {
    const canonical = (validateHandle("  Han   SOLO ") as { ok: true; handle: string }).handle;
    expect(normalizeHandle("  Han   SOLO ")).toBe(canonical.toLowerCase());
  });
});

describe("starter loadout", () => {
  it("matches v1 createStarterShipForPlayer + join seeding", () => {
    expect(STARTER_SHIP).toMatchObject({ classKey: "starter_scout", holds: 20, shields: 15, fighters: 0, torps: 0 });
    expect(STARTING_SECTOR).toBe(0);
  });
});
