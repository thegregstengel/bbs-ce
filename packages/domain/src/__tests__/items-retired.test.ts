import { describe, expect, it } from "vitest";
import { DEFAULT_ITEMS_CATALOG, ORDNANCE_ITEM_KEYS, RETIRED_ITEM_KEYS, isRetiredItem } from "../index.js";

describe("retired items", () => {
  it("retires the cloak field and nothing else", () => {
    expect([...RETIRED_ITEM_KEYS]).toEqual(["cloak_field"]);
    expect(isRetiredItem("cloak_field")).toBe(true);
    expect(isRetiredItem("proximity_mine")).toBe(false);
  });

  it("keeps the catalog row and the deploy mapping, so a held one still has a name and still deploys", () => {
    expect(DEFAULT_ITEMS_CATALOG.items.some((i) => i.key === "cloak_field")).toBe(true);
    expect(ORDNANCE_ITEM_KEYS.cloak_fields).toBe("cloak_field");
  });

  it("only retires keys the default catalog knows", () => {
    const keys = new Set(DEFAULT_ITEMS_CATALOG.items.map((i) => i.key));
    for (const key of RETIRED_ITEM_KEYS) expect(keys.has(key)).toBe(true);
  });
});
