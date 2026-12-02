/**
 * ONE DOCK, ONE DOOR — the merged Station Directory.
 *
 * Sector 0 holds exactly ONE port row (a `stardock`). The client used to draw
 * it twice — a Nav "Port" tab built from the catalog services and a "Starport"
 * tab built from a hardcoded floor plan — so one building had two repair bays,
 * two supply shops and two descriptions.
 *
 * These tests hold the merged surface to two promises:
 *   1. NOTHING IS LOST. Every service the catalog grants is reachable.
 *   2. NOTHING IS DOUBLED. No two rows run the same call.
 *
 * They are driven by the REAL catalog defaults, not a fixture, so a services
 * edit in `@bbs/domain` moves this test with it.
 */
import { describe, it, expect } from "vitest";
import { capitalFactionOf, DEFAULT_MARKET_CATALOG, isRegistryArchetype, STARPORT_ARCHETYPES } from "@bbs/domain";
import { buildStarportDirectory, PORT_SERVICE_CARDS, starportFactionOf } from "../portDirectory";

const servicesOf = (key: string): string[] => {
  const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === key);
  if (!archetype) throw new Error(`no such archetype: ${key}`);
  return [...archetype.services];
};

const directoryFor = (archetype: string, overrides?: string[]) =>
  buildStarportDirectory({ archetype, services: overrides ?? servicesOf(archetype) });

const names = (archetype: string) => directoryFor(archetype).map((e) => e.name);

describe("starport Station Directory", () => {
  it("the stardock (sector 0) keeps every service the catalog grants it", () => {
    const dir = directoryFor("stardock");
    const services = servicesOf("stardock");

    // THE regression this whole change must not cause: losing a shop.
    expect(names("stardock")).toEqual(
      expect.arrayContaining([
        "Trading Floor",
        "Galactic Bank",
        "Tavern",
        "Defense Contracts",
        "Provisions Counter",
        "CoreStar Tactical Supply",
        "Nebula Ship Sales & Acquisitions",
        "Hangar",
        "TriStar Shipyard & Maintenance Bay",
        "Federation Contract Office",
        "Vanguard Colonial Recruitment",
        "Federation Bounty Registry",
      ])
    );

    // Every catalog service is either its own row or absorbed by a place that
    // IS on the floor plan. Nothing may simply vanish.
    const rendered = new Set(dir.filter((e) => e.kind === "service").map((e) => e.key));
    const absorbed = new Set(["repair", "shipyard", "recruitment"]);
    for (const service of services) {
      expect(rendered.has(service) || absorbed.has(service), `service "${service}" is unreachable`).toBe(true);
    }
  });

  it("offers trading AND ship sales AND exactly one repair entry", () => {
    const dir = directoryFor("stardock");

    expect(dir.filter((e) => e.service === "trading")).toHaveLength(1);
    expect(dir.filter((e) => e.place === "shipSales")).toHaveLength(1);

    // The maintenance bay's "Repair Ship" button and the catalog Repair Bay
    // card are the SAME `ship.repair` mutation. Exactly one of them survives.
    const repairEntries = dir.filter((e) => e.place === "shipyard" || e.service === "repair");
    expect(repairEntries).toHaveLength(1);
    expect(repairEntries[0]!.kind).toBe("place");
    expect(dir.some((e) => e.name === PORT_SERVICE_CARDS.repair!.name)).toBe(false);
  });

  it("draws no row twice at any starport", () => {
    for (const archetype of STARPORT_ARCHETYPES) {
      const dir = directoryFor(archetype);
      expect(new Set(dir.map((e) => e.key)).size, `${archetype} keys`).toBe(dir.length);
      expect(new Set(dir.map((e) => e.name)).size, `${archetype} names`).toBe(dir.length);
      // The provisions counter (turns) and the tactical supply shelf
      // (deployables) share the `supplies` key but are different shops — they
      // must not share a description either.
      expect(new Set(dir.map((e) => e.description)).size, `${archetype} descriptions`).toBe(dir.length);
      // Nor an icon. Two rows wearing the same glyph is how "one building,
      // two doors" read to a player scanning the list.
      expect(new Set(dir.map((e) => e.icon)).size, `${archetype} icons`).toBe(dir.length);
    }
  });

  it("follows the catalog rather than the archetype — dropping a service drops its row", () => {
    // `banking` already left the `federation` archetype; if it ever leaves a
    // starport the directory must react without a code change.
    const withBank = names("stardock");
    const withoutBank = buildStarportDirectory({
      archetype: "stardock",
      services: servicesOf("stardock").filter((s) => s !== "banking"),
    }).map((e) => e.name);

    expect(withBank).toContain("Galactic Bank");
    expect(withoutBank).not.toContain("Galactic Bank");
    expect(withoutBank).toEqual(withBank.filter((n) => n !== "Galactic Bank"));
  });

  it("gates the bounty registry on the SAME predicate the server gates on", () => {
    for (const archetype of STARPORT_ARCHETYPES) {
      const hasBoard = directoryFor(archetype).some((e) => e.place === "bountyBoard");
      expect(hasBoard, `${archetype} registry`).toBe(isRegistryArchetype(archetype));
    }
    // Concretely: the Merchant Exchange is not a capital, so no registry.
    expect(names("merchant_exchange").join()).not.toMatch(/Registry/);
    expect(names("stardock")).toContain("Federation Bounty Registry");
    expect(names("pirate_haven")).toContain("Bounty Hunter Registry");
  });

  it("signs each dock with its own faction, and the Exchange with none", () => {
    expect(starportFactionOf("stardock")).toBe("federation");
    expect(starportFactionOf("pirate_haven")).toBe("pirate");
    expect(starportFactionOf("merchant_exchange")).toBe("neutral");
    // …and does it by DELEGATING to the domain answer, not by a second
    // archetype table. `screenData` reads this same function.
    for (const archetype of STARPORT_ARCHETYPES) {
      expect(starportFactionOf(archetype)).toBe(capitalFactionOf(archetype) ?? "neutral");
    }
    expect(starportFactionOf(null)).toBe("neutral");

    // The neutral trade hub used to wear Federation branding.
    expect(names("merchant_exchange").join()).not.toMatch(/Federation|Vanguard/);
    expect(names("merchant_exchange")).toContain("Open Market Ship Brokerage");
    expect(names("pirate_haven")).toContain("Blackheart Shipbreakers");
  });

  it("shows the archetype's own extras — price board, upgrades, black market", () => {
    expect(names("merchant_exchange")).toContain("Refresh prices from the board");
    expect(names("merchant_exchange")).toContain("Upgrade Yard");
    expect(names("stardock")).not.toContain("Refresh prices from the board");
    expect(names("pirate_haven")).toContain("Black Market");
    expect(names("stardock")).not.toContain("Black Market");
  });

  it("collapses to the contract desk when the catalog grants nothing", () => {
    // Missions are not gated on a port service server-side, so the desk is the
    // one unconditional room; everything else is catalog- or registry-gated.
    const bare = buildStarportDirectory({ archetype: null, services: [] });
    expect(bare.map((e) => e.key)).toEqual(["contracts"]);
    expect(bare.some((e) => e.place === "bountyBoard")).toBe(false);
  });

  it("every service row carries the token NavScreen dispatches on", () => {
    for (const archetype of STARPORT_ARCHETYPES) {
      for (const entry of directoryFor(archetype)) {
        if (entry.kind !== "service") continue;
        expect(PORT_SERVICE_CARDS[entry.key]!.service).toBe(entry.service);
      }
    }
  });
});
