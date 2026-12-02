/**
 * Payload-aware severity (amendment approved 2026-08-06).
 *
 * `CombatResolved` carries two different stories on one type: the defender's
 * copy ("someone attacked you") and the attacker's copy of a PvE kill they
 * chose to start. Both used to render `critical` — a red border five to
 * twelve times a session — while being AMBUSHED wrote `NpcAmbush`, which is
 * in neither the feed nor the recap set and is invisible. The asymmetry ran
 * backwards.
 */
import { describe, it, expect } from "vitest";
import { feedSeverityFor, FEED_HIGHLIGHT_EVENT_TYPES, FEED_EVENT_TYPES } from "../feed.js";

describe("feedSeverityFor", () => {
  it("asked about a TYPE with no payload, gives the type-level answer", () => {
    // The highlights list derives itself this way, so refining here would
    // silently drop combat out of "Your Recent Highlights".
    expect(feedSeverityFor("CombatResolved")).toBe("critical");
    expect(feedSeverityFor("PlayerJoined")).toBe("minor");
    expect(feedSeverityFor("SomethingUnlisted")).toBe("standard");
  });

  it("keeps the defender's copy critical — you were attacked", () => {
    expect(feedSeverityFor("CombatResolved", { attackerHandle: "Raider" })).toBe("critical");
    expect(feedSeverityFor("CombatResolved", { attackerPlayerId: "abc" })).toBe("critical");
  });

  it("demotes a PvE kill you started to ambient chatter", () => {
    expect(feedSeverityFor("CombatResolved", { kind: "pve", npcName: "Pirate" })).toBe("minor");
  });

  it("still shouts when the PvE fight cost you the ship", () => {
    expect(
      feedSeverityFor("CombatResolved", { kind: "pve", destroyed: { attacker: true } })
    ).toBe("critical");
  });

  it("treats PvP you initiated as consequential but not a fire", () => {
    expect(feedSeverityFor("CombatResolved", { defenderHandle: "Victim" })).toBe("major");
  });

  it("leaves every other type payload-independent", () => {
    for (const type of FEED_EVENT_TYPES) {
      if (type === "CombatResolved") continue;
      expect(feedSeverityFor(type, { anything: true })).toBe(feedSeverityFor(type));
    }
  });

  it("keeps the highlights list intact", () => {
    expect(FEED_HIGHLIGHT_EVENT_TYPES).toContain("CombatResolved");
  });
});
