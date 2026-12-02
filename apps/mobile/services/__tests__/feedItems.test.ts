/**
 * toFeedItem — THE seam between the outbox and FeedScreen's item shape.
 *
 * This is the join the announcements backend had to hit: FeedScreen has
 * rendered `item.type === 'player_announcement'` (purple card, byline) and
 * filtered on it (the Players chip) since #821. If the adapter typed the new
 * `PlayerAnnouncement` event as anything else, the whole feature would post
 * successfully and render as a generic economy line. These tests pin it.
 */
import { describe, expect, it } from "vitest";
import { FEED_EVENT_TYPES } from "@bbs/contracts";
import { categoryFor, feedItemTypeFor, toFeedItem } from "../eventDescriptions";

const row = (over: Partial<Parameters<typeof toFeedItem>[0]> = {}) => ({
  id: 42,
  eventType: "PlayerAnnouncement",
  private: false,
  payload: { playerId: "p-1", handle: "Redmaw", body: "Buying ore at Sector 12" },
  at: "2026-08-04T12:00:00.000Z",
  ...over,
});

describe("feedItemTypeFor", () => {
  it("maps the new event onto the render path that already existed", () => {
    expect(feedItemTypeFor("PlayerAnnouncement", false)).toBe("player_announcement");
  });

  it("keeps every pre-existing mapping intact", () => {
    expect(feedItemTypeFor("VersionUpdate", false)).toBe("version_update");
    expect(feedItemTypeFor("AdminAnnouncement", false)).toBe("system_message");
    expect(feedItemTypeFor("CombatResolved", true)).toBe("system_message");
    expect(feedItemTypeFor("PlanetClaimed", false)).toBe("economy");
  });

  it("`PlayerAnnouncement` is a real FEED type, so the hydrate will actually carry it", () => {
    expect([...FEED_EVENT_TYPES]).toContain("PlayerAnnouncement");
  });
});

describe("toFeedItem", () => {
  it("builds the announcement item FeedScreen renders: type, author byline, purple category", () => {
    const item = toFeedItem(row());
    expect(item.type).toBe("player_announcement");
    expect(item.message).toBe("Buying ore at Sector 12");
    expect(item.author).toEqual({ playerId: "p-1", displayName: "Redmaw" });
    // 📣 player badge — the same category the hydrate and the live tail use.
    expect(item.category).toBe("player");
    expect(categoryFor("PlayerAnnouncement")).toBe("player");
  });

  it("passes FeedScreen's Players/Game source filter on the right side", () => {
    const announcement = toFeedItem(row());
    const game = toFeedItem(row({ eventType: "PlanetClaimed", payload: {} }));
    expect(announcement.type === "player_announcement").toBe(true);
    expect(game.type === "player_announcement").toBe(false);
  });

  it("always sets `timestamp` — FeedItem renders that field, not createdAt", () => {
    const item = toFeedItem(row());
    expect(item.timestamp).toBe("2026-08-04T12:00:00.000Z");
    expect(item.createdAt).toBe("2026-08-04T12:00:00.000Z");
  });

  it("survives a thin payload (an announcement whose body was scrubbed)", () => {
    const item = toFeedItem(row({ payload: {} }));
    expect(item.type).toBe("player_announcement");
    expect(item.author).toEqual({ playerId: "", displayName: "A captain" });
    expect(typeof item.message).toBe("string");
    expect((item.message as string).length).toBeGreaterThan(0);
  });

  it("attaches no author to non-announcement events (no stray report button)", () => {
    expect(toFeedItem(row({ eventType: "PlanetClaimed", payload: {} })).author).toBeUndefined();
  });

  it("ids are stringified so the de-dupe between hydrate and live tail matches", () => {
    expect(toFeedItem(row({ id: 42 })).id).toBe("42");
    expect(toFeedItem(row({ id: "42" })).id).toBe("42");
  });
});
