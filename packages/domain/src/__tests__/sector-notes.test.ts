import { describe, expect, it } from "vitest";
import { FAVORITE_TAG_MAX_LENGTH, normalizeFavoriteTag } from "../sector-notes.js";

describe("normalizeFavoriteTag (#416)", () => {
  it("trims, collapses inner whitespace, and caps the length", () => {
    expect(normalizeFavoriteTag("  Fuel   stop ")).toBe("Fuel stop");
    expect(normalizeFavoriteTag("x".repeat(40))).toHaveLength(FAVORITE_TAG_MAX_LENGTH);
  });

  it("empty, blank and null all mean no tag", () => {
    for (const raw of ["", "   ", null, undefined]) expect(normalizeFavoriteTag(raw)).toBeNull();
  });
});
