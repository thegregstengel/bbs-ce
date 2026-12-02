/**
 * What a captain is told AT THE MOMENT a minefield hits them.
 *
 * A real player walked into another player's mines, lost their ship, and
 * reported: "I hit a hazard, took a very small amount of damage, but all of
 * my turns were drained." Then, an hour later: "So was I destroyed?"
 *
 * Three separate things produced that confusion, and all three are pinned
 * here. (The FEED entry read afterwards is a different renderer —
 * describeEvent — fixed separately.)
 */
import { describe, it, expect } from "vitest";
import { formatMineHit } from "../mineHit";

describe("formatMineHit", () => {
  it("is titled Mines, never Hazard — a mine is a weapon someone placed", () => {
    const hit = formatMineHit({ minesTriggered: 3, mineDamage: 116, hullDamage: 0, shipDestroyed: false });
    expect(hit!.title).toBe("Mines!");
    expect(hit!.title.toLowerCase()).not.toContain("hazard");
  });

  it("names the captain who laid the field", () => {
    const hit = formatMineHit({ minesTriggered: 3, mineDamage: 116, ownerHandle: "Lucifer", shipDestroyed: false });
    expect(hit!.body).toContain("Lucifer");
  });

  it("says the ship was destroyed, and names all three losses", () => {
    // "So was I destroyed?" — nothing on this path read shipDestroyed at all.
    const hit = formatMineHit({ minesTriggered: 3, mineDamage: 116, shipDestroyed: true, ownerHandle: "Lucifer" });
    expect(hit!.destroyed).toBe(true);
    expect(hit!.title).toBe("Ship Destroyed");
    expect(hit!.body).toContain("Lucifer");
    expect(hit!.body).toMatch(/cargo/i);
    expect(hit!.body).toMatch(/turns/i);
    expect(hit!.body).toMatch(/Sector 0/i);
  });

  it("does not claim SHIELD damage when the hull took it", () => {
    // The old warp copy said "shield damage" unconditionally.
    const hit = formatMineHit({ minesTriggered: 1, mineDamage: 40, hullDamage: 12, shipDestroyed: false });
    expect(hit!.body).not.toMatch(/shield/i);
    expect(hit!.body).toContain("12 to the hull");
  });

  it("stays quiet when no mine fired", () => {
    expect(formatMineHit(null)).toBeNull();
    expect(formatMineHit({ mineDamage: 0 })).toBeNull();
  });

  it("renders without an owner (older rows carry none)", () => {
    const hit = formatMineHit({ minesTriggered: 2, mineDamage: 30, shipDestroyed: false });
    expect(hit!.body).not.toContain("laid by");
    expect(hit!.body).toContain("2 mines");
  });
});

describe("formatMineHit — #370 survival floor", () => {
  it("says the hull is holding at 1 and the next hit kills", () => {
    const hit = formatMineHit({ minesTriggered: 10, mineDamage: 320, hullDamage: 39, shipDestroyed: false, survivalFloor: true });
    expect(hit!.title).toBe("Barely Alive");
    expect(hit!.body).toContain("holding at 1");
    expect(hit!.destroyed).toBe(false);
  });
});
