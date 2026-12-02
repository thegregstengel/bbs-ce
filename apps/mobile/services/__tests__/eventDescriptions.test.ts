/**
 * Guardrail (demanded by packages/domain/src/feed.ts): every event type in
 * FEED_EVENT_TYPES and RECAP_EVENT_TYPES must have a real describeEvent
 * case — an event type added to the domain lists without client copy lands
 * here as a failing test, not as camel-case noise in the player feed.
 *
 * Payloads are {} on purpose: old outbox rows are thin, so every case must
 * survive missing fields.
 */
import { describe, expect, it } from "vitest";
import { FEED_EVENT_TYPES, FEED_REACTION_TYPES, RECAP_EVENT_TYPES } from "@bbs/contracts";
import { describeEvent, FEED_REACTION_CHIPS, toFeedItem } from "../eventDescriptions";

/** What the generic default renders: "PlanetCaptured" → "Planet Captured". */
const genericDefault = (eventType: string) => eventType.replace(/([A-Z])/g, " $1").trim();

describe("describeEvent covers every curated event type", () => {
  const curated = [...new Set<string>([...FEED_EVENT_TYPES, ...RECAP_EVENT_TYPES])];

  it("has types to check (domain lists are wired through contracts)", () => {
    expect(curated.length).toBeGreaterThanOrEqual(FEED_EVENT_TYPES.length);
  });

  for (const eventType of curated) {
    it(`${eventType}: empty payload renders a real description, not the generic default`, () => {
      const text = describeEvent(eventType, {});
      expect(typeof text).toBe("string");
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toBe(genericDefault(eventType));
    });

    it(`${eventType}: tolerates a missing payload entirely`, () => {
      expect(() => describeEvent(eventType, undefined)).not.toThrow();
      expect(describeEvent(eventType, null)).not.toBe(genericDefault(eventType));
    });
  }
});

/**
 * The reaction vocabulary is owned by @bbs/domain (the toggle mutation
 * validates against it) but the RN bundle cannot import contracts at runtime,
 * so the chip row mirrors the keys. This is the test that makes the mirror
 * safe: a reaction added, removed or renamed on the server without the chips
 * following lands here.
 */
describe("feed reaction chips mirror the domain vocabulary", () => {
  it("has the same keys, in the same order", () => {
    expect(FEED_REACTION_CHIPS.map((c) => c.key)).toEqual([...FEED_REACTION_TYPES]);
  });

  it("gives every reaction an emoji to render", () => {
    for (const chip of FEED_REACTION_CHIPS) expect(chip.emoji.length).toBeGreaterThan(0);
  });
});

describe("toFeedItem carries reactions across both feed paths", () => {
  const row = { id: 7, eventType: "PlanetClaimed", private: false, payload: {}, at: "2026-08-05T00:00:00.000Z" };

  it("passes the hydrate's counts and my own set straight through", () => {
    const item = toFeedItem({ ...row, reactions: { great: 3, upvote: 1 }, myReactions: ["great"] });
    expect(item.reactions).toEqual({ great: 3, upvote: 1 });
    expect(item.myReactions).toEqual(["great"]);
  });

  it("defaults to empty for a live-tail row, which has none yet", () => {
    const item = toFeedItem(row);
    expect(item.reactions).toEqual({});
    expect(item.myReactions).toEqual([]);
  });
});

describe("destruction tells the player what happened and what it cost", () => {
  it("names who laid the minefield", () => {
    // A real player reported this as "I hit a hazard" — they could not tell a
    // mine from terrain, and the payload has carried ownerHandle all along.
    const msg = describeEvent("OrdnanceTriggered", {
      minesTriggered: 3, mineDamage: 116, sectorNumber: 60, ownerHandle: "Lucifer", shipDestroyed: true,
    });
    expect(msg).toContain("Lucifer");
    expect(msg).toContain("minefield".length ? "mine" : "");
    expect(msg).toContain("sector 60");
    expect(msg).toContain("destroyed");
  });

  it("still renders when the layer is unknown (older rows carry no ownerHandle)", () => {
    const msg = describeEvent("OrdnanceTriggered", { minesTriggered: 2, mineDamage: 40, sectorNumber: 7 });
    expect(msg).toContain("sector 7");
    expect(msg).not.toContain("laid by");
  });

  it("says destruction costs the remaining turns", () => {
    const msg = describeEvent("ShipDestroyed", { cause: "ordnance_trigger", starterGranted: true });
    expect(msg).toContain("turns are lost");
    expect(msg).toContain("next reset");
  });
});

describe("an escape is neither a win nor a loss (#406)", () => {
  // Payload shapes from combat.ts: every copy carries winner "escape".
  it("the attacker's copy says the target slipped away, not 'You lost'", () => {
    const msg = describeEvent("CombatResolved", { winner: "escape", kind: "pvp", defenderHandle: "xyz", destroyed: {} });
    expect(msg).toContain("xyz slipped away");
    expect(msg).not.toMatch(/lost/i);
  });

  it("the defender's copy says they slipped away, not 'you fought them off'", () => {
    const msg = describeEvent("CombatResolved", { winner: "escape", attackerHandle: "Ddg", attackerPlayerId: "p1", destroyed: {} });
    expect(msg).toContain("you slipped away");
    expect(msg).not.toContain("fought them off");
  });

  it("escaping an NPC isn't 'driven off'", () => {
    const msg = describeEvent("CombatResolved", { winner: "escape", kind: "pve", npcName: "Raider", destroyed: {} });
    expect(msg).toBe("You slipped away from Raider");
  });

  it("wins and losses still read as before", () => {
    expect(describeEvent("CombatResolved", { winner: "attacker", kind: "pvp", defenderHandle: "xyz", destroyed: {} })).toContain("You defeated xyz");
    expect(describeEvent("CombatResolved", { winner: "defender", kind: "pvp", defenderHandle: "xyz", destroyed: {} })).toContain("You lost to xyz");
  });
});

describe("hidden planet locations (#338)", () => {
  it("a stranger's claim reads without a sector — never 'sector ?'", () => {
    const msg = describeEvent("PlanetClaimed", { handle: "Vex", planetName: "Hollow Reach" });
    expect(msg).toBe("Vex claimed Hollow Reach");
    expect(msg).not.toContain("sector");
  });

  it("a stranger's capture names both captains and no sector", () => {
    expect(describeEvent("PlanetCaptured", { capturedByHandle: "Vex", planetName: "Hollow Reach", fromHandle: "Ori" })).toBe(
      "Vex captured Hollow Reach from Ori"
    );
  });

  it("keeps the sector when the server sends it (owner / corp / finder)", () => {
    expect(describeEvent("PlanetClaimed", { handle: "Vex", planetName: "Hollow Reach", sectorNumber: 412 })).toBe(
      "Vex claimed Hollow Reach in sector 412"
    );
    expect(
      describeEvent("PlanetCaptured", { capturedByHandle: "Vex", planetName: "Hollow Reach", sectorNumber: 0, fromHandle: "Ori" })
    ).toBe("Vex captured Hollow Reach in sector 0 from Ori");
  });

  it("thin rows still read as a story", () => {
    expect(describeEvent("PlanetClaimed", {})).toBe("A captain claimed a planet");
    expect(describeEvent("PlanetCaptured", {})).toBe("A captain captured a planet");
  });
});

describe("OrdnanceDestroyed — #371 sweeps", () => {
  it("a sweep reads as swept, an attack still reads as destroyed", () => {
    const base = { sectorNumber: 44, attackerHandle: "Warden", units: 15, kind: "mines" };
    expect(describeEvent("OrdnanceDestroyed", { ...base, swept: true })).toBe("🧹 Warden swept 15 of your mines in sector 44");
    expect(describeEvent("OrdnanceDestroyed", base)).toBe("💥 Warden destroyed 15 of your mines in sector 44");
  });

  it("corp-mate copies name the field owner (#614)", () => {
    const msg = describeEvent("OrdnanceDestroyed", {
      sectorNumber: 44,
      attackerHandle: "Warden",
      units: 15,
      kind: "turrets",
      role: "corp",
      ownerHandle: "Lucifer",
    });
    expect(msg).toContain("Warden");
    expect(msg).toContain("Lucifer's");
    expect(msg).toContain("turrets");
    expect(msg).not.toContain("your turrets");
  });
});

describe("PlanetRaidReport names the attacker (#614)", () => {
  it("defender copy says who is attacking", () => {
    const msg = describeEvent("PlanetRaidReport", {
      role: "defender",
      planetName: "Hollow",
      attackerHandle: "Jakub",
      won: false,
      garrisonAfter: 80,
    });
    expect(msg).toContain("Jakub is attacking Hollow");
    expect(msg).toContain("garrison held");
    expect(msg).toContain("80");
  });

  it("corp-mate copy marks the corp planet", () => {
    const msg = describeEvent("PlanetRaidReport", {
      role: "corp",
      planetName: "Citadel",
      attackerHandle: "Sauce",
      won: true,
      garrisonAfter: 0,
    });
    expect(msg).toContain("Sauce is attacking corp planet Citadel");
    expect(msg).toContain("overrun");
  });

  it("thin older defender rows still render without a named attacker", () => {
    expect(describeEvent("PlanetRaidReport", { role: "defender", planetName: "Hollow", won: false })).toContain(
      "An enemy captain is attacking Hollow"
    );
  });
});

describe("OrdnanceFieldReport corp witnesses (#614)", () => {
  it("owner copy still says your minefield", () => {
    const msg = describeEvent("OrdnanceFieldReport", {
      role: "owner",
      victimHandle: "Raider",
      sectorNumber: 9,
      minesTriggered: 2,
      mineDamage: 40,
      minesRemaining: 58,
      shipDestroyed: false,
    });
    expect(msg).toContain("Raider hit your minefield");
    expect(msg).toContain("sector 9");
  });

  it("corp-mate copy names the planter's field", () => {
    const msg = describeEvent("OrdnanceFieldReport", {
      role: "corp",
      victimHandle: "Raider",
      ownerHandle: "Lucifer",
      sectorNumber: 9,
      minesTriggered: 2,
      mineDamage: 40,
      minesRemaining: 58,
      shipDestroyed: true,
    });
    expect(msg).toContain("Raider was destroyed by Lucifer's minefield");
    expect(msg).not.toContain("your minefield");
  });
});
