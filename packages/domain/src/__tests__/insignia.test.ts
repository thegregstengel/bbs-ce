/** Season insignia — registry shape, decorate helpers, sector-name gate. */
import { describe, expect, it } from "vitest";
import {
  GOAL_GOLD_INSIGNIA,
  INSIGNIA_REGISTRY,
  INSIGNIA_SLOTS,
  PERMANENT_INSIGNIA_KEYS,
  baneInsigniaFor,
  isPermanentInsignia,
  decorateHandle,
  decorateShipName,
  insigniaDefFor,
  insigniaFamilyOf,
  qualifiesVoidScarred,
  validateSectorName,
} from "../insignia.js";
import { DEFAULT_GOALS_CATALOG } from "../goals.js";
import { DEFAULT_PROFANITY_DENYLIST } from "../social.js";
import { validateEventTemplates, type EventTemplate } from "../events.js";

describe("insignia registry", () => {
  it("keys are unique and every slot is a known slot", () => {
    const keys = INSIGNIA_REGISTRY.map((d) => d.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const def of INSIGNIA_REGISTRY) expect(INSIGNIA_SLOTS).toContain(def.slot);
  });

  it("carries the seed set on the right slots", () => {
    const bySlot = (slot: string) => INSIGNIA_REGISTRY.filter((d) => d.slot === slot).map((d) => d.key);
    expect(bySlot("shipPrefix").sort()).toEqual(["hull_whisperer", "npc_bane", "void_scarred"]);
    expect(bySlot("epithet").sort()).toEqual(["dread_captain", "kessel_runner", "legend_ascendant", "merchant_prince", "shadow_broker", "vanguardian"]);
    expect(bySlot("sectorName")).toEqual(["cartographers_mark"]);
    expect(bySlot("beaconMark")).toEqual(["corsair_sigil"]);
    expect(bySlot("fanfare")).toEqual(["honored_arrival"]);
    expect(bySlot("postTitle")).toEqual(["imperial_charter"]);
    expect(insigniaDefFor("corsair_sigil")?.glyph).toBe("☠");
  });

  it("dynamic bane keys resolve through their family", () => {
    const bane = baneInsigniaFor({ id: "npc-123", name: "Redmaw" });
    expect(bane).toEqual({ key: "npc_bane:npc-123", label: "Redmaw's Bane" });
    expect(insigniaFamilyOf(bane.key)).toBe("npc_bane");
    expect(insigniaDefFor(bane.key)?.key).toBe("npc_bane");
    expect(insigniaDefFor("no_such_thing")).toBeUndefined();
  });

  it("GOAL_GOLD_INSIGNIA maps real catalog goals (with Gold tiers) to real epithets", () => {
    for (const [goalId, insigniaKey] of Object.entries(GOAL_GOLD_INSIGNIA)) {
      const goal = DEFAULT_GOALS_CATALOG.goals.find((g) => g.id === goalId);
      expect(goal, `goal ${goalId}`).toBeDefined();
      expect(goal!.tiers.some((t) => t.name === "Gold")).toBe(true);
      const def = insigniaDefFor(insigniaKey);
      expect(def?.slot).toBe("epithet");
    }
  });
});

describe("founder tier (permanent insignia)", () => {
  it("vanguardian is the founder tier: permanent, static, an epithet", () => {
    expect(PERMANENT_INSIGNIA_KEYS).toEqual(["vanguardian"]);
    const def = insigniaDefFor("vanguardian")!;
    expect(def.slot).toBe("epithet");
    expect(def.label).toBe("Vanguardian");
    expect(def.dynamic).toBeUndefined(); // static — re-mints need no resolved label
    expect(isPermanentInsignia("vanguardian")).toBe(true);
    expect(isPermanentInsignia("hull_whisperer")).toBe(false);
    expect(isPermanentInsignia("npc_bane:some-npc")).toBe(false);
  });

  it("decorates the handle like any epithet", () => {
    expect(decorateHandle("Vega", { epithet: "Vanguardian" })).toBe("Vega, Vanguardian");
  });
});

describe("decorate helpers — the one format", () => {
  it("epithet decorates the handle; bare handles pass through", () => {
    expect(decorateHandle("Vega", { epithet: "the Kessel Runner" })).toBe("Vega, the Kessel Runner");
    expect(decorateHandle("Vega", {})).toBe("Vega");
    expect(decorateHandle("Vega", null)).toBe("Vega");
  });

  it("shipPrefix decorates the ship line", () => {
    expect(decorateShipName("SS Starter", { shipPrefix: "Void-Scarred" })).toBe("⚔ Void-Scarred SS Starter");
    expect(decorateShipName("SS Starter", undefined)).toBe("SS Starter");
  });
});

describe("Void-Scarred trigger", () => {
  it("fires strictly below 10% of max, survivors only", () => {
    expect(qualifiesVoidScarred(3, 40)).toBe(true); // 7.5%
    expect(qualifiesVoidScarred(4, 40)).toBe(false); // exactly 10% — no
    expect(qualifiesVoidScarred(0, 40)).toBe(false); // destroyed, not scarred
    expect(qualifiesVoidScarred(5, 0)).toBe(false); // degenerate max
  });
});

describe("validateSectorName — the profanity/shape gate", () => {
  const deny = DEFAULT_PROFANITY_DENYLIST;

  it("accepts a handle-like name with apostrophes, collapsing spaces", () => {
    const v = validateSectorName("  Vega's   Folly ", deny);
    expect(v).toEqual({ ok: true, name: "Vega's Folly" });
  });

  it("rejects clearly: length, charset, profanity", () => {
    expect(validateSectorName("ab", deny).ok).toBe(false);
    expect(validateSectorName("a".repeat(25), deny).ok).toBe(false);
    expect(validateSectorName("no❤️emoji", deny).ok).toBe(false);
    expect(validateSectorName("semi;colon", deny).ok).toBe(false);
    const profane = validateSectorName("Shitstorm Reach", deny);
    expect(profane.ok).toBe(false);
    if (!profane.ok) expect(profane.reason).toMatch(/not fit/);
  });

  it("24 chars is the ceiling, inclusive", () => {
    expect(validateSectorName("a".repeat(24), deny).ok).toBe(true);
  });
});

describe("event template insignia rewards", () => {
  const base: Omit<EventTemplate, "rewards"> = {
    key: "t1",
    title: "T",
    description: "d",
    tier: "easy",
    objectives: [{ actionType: "sector_visit", target: { kind: "any" }, count: 1, description: "go", required: true }],
  };

  it("accepts a registry key, rejects unknown and dynamic keys", () => {
    expect(validateEventTemplates([{ ...base, rewards: { credits: 1, xp: 1, turns: 0, insigniaKey: "corsair_sigil" } }])).toEqual([]);
    expect(
      validateEventTemplates([{ ...base, rewards: { credits: 1, xp: 1, turns: 0, insigniaKey: "nope" } }]).join()
    ).toMatch(/unknown insignia/);
    expect(
      validateEventTemplates([{ ...base, rewards: { credits: 1, xp: 1, turns: 0, insigniaKey: "npc_bane" } }]).join()
    ).toMatch(/dynamic insignia/);
  });

  it("rejects the founder tier — only the founder bestows it", () => {
    expect(
      validateEventTemplates([{ ...base, rewards: { credits: 1, xp: 1, turns: 0, insigniaKey: "vanguardian" } }]).join()
    ).toMatch(/founder insignia/);
  });
});
