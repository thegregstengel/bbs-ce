/** Comms-hub leg 4: Galaxy posts join the ONE timeline through the same item shape as stories. */
import { describe, expect, it, vi } from "vitest";

// screenData pulls the tRPC client (→ firebase) at module scope; the test needs only the pure adapters.
vi.mock("../backend", () => ({ isPg: () => true, trpc: {} }));
vi.mock("../../config/firebase", () => ({ auth: { currentUser: null } }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: async () => null, setItem: async () => undefined } }));

import { mergeByTime, toPostItem } from "../screenData";
import { toFeedItem } from "../eventDescriptions";

describe("toPostItem", () => {
  it("builds the purple-card item: prefixed id, player category, byline, mention names, no reactions", () => {
    const item = toPostItem({ id: 7, playerId: "p1", handle: "Sauce", decoratedHandle: "Sauce, the Vanguardian", body: "@Han Solo buying organics", at: "2026-09-30T12:00:00.000Z", mentions: [{ kind: "player", id: "p2", name: "Han Solo" }], mentionsMe: true });
    expect(item).toMatchObject({ id: "post-7", type: "galaxy_post", category: "player", private: false, mentions: ["Han Solo"], mentionsMe: true, author: { playerId: "p1", displayName: "Sauce, the Vanguardian" } });
    expect(item.reactions).toEqual({});
  });
});

describe("mergeByTime", () => {
  it("interleaves posts and stories newest-first and keeps arrival order on ties", () => {
    const story = toFeedItem({ id: 100, eventType: "PortCaptured", private: false, pinned: false, payload: {}, at: "2026-09-30T12:00:05.000Z", reactions: {}, myReactions: [] } as never);
    const post = toPostItem({ id: 1, playerId: "p", handle: "H", body: "hi", at: "2026-09-30T12:00:10.000Z" });
    const older = toPostItem({ id: 2, playerId: "p", handle: "H", body: "old", at: "2026-09-30T11:00:00.000Z" });
    expect(mergeByTime([story, older, post]).map((i) => i.id)).toEqual(["post-1", "100", "post-2"]);
  });
});
