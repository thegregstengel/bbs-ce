/**
 * Federation tow predicates (#601 / Lucifer) — pure domain half.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_FACTION_CONFIG } from "../factions.js";
import { pickAdjacentFedTowDestination, shouldFedTow } from "../fed-tow.js";

describe("shouldFedTow", () => {
  const cfg = DEFAULT_FACTION_CONFIG;

  it("tows only at alignment ≥ threshold in federation territory", () => {
    expect(shouldFedTow({ alignment: 1000, territory: "federation" }, cfg)).toBe(true);
    expect(shouldFedTow({ alignment: 999, territory: "federation" }, cfg)).toBe(false);
    expect(shouldFedTow({ alignment: 1000, territory: "unincorporated" }, cfg)).toBe(false);
    expect(shouldFedTow({ alignment: 1000, territory: "pirate" }, cfg)).toBe(false);
  });

  it("respects a lowered fedTowAlignment knob", () => {
    const low = { ...cfg, fedTowAlignment: 900 };
    expect(shouldFedTow({ alignment: 900, territory: "federation" }, low)).toBe(true);
    expect(shouldFedTow({ alignment: 899, territory: "federation" }, low)).toBe(false);
  });
});

describe("pickAdjacentFedTowDestination", () => {
  it("prefers the lowest-numbered non-Fed neighbor", () => {
    expect(
      pickAdjacentFedTowDestination([
        { number: 5, territory: "federation" },
        { number: 12, territory: "unincorporated" },
        { number: 3, territory: "pirate" },
        { number: 8, territory: "unincorporated" },
      ])
    ).toBe(3);
  });

  it("returns null when every neighbor is still Fed", () => {
    expect(
      pickAdjacentFedTowDestination([
        { number: 1, territory: "federation" },
        { number: 2, territory: "federation" },
      ])
    ).toBeNull();
  });
});
