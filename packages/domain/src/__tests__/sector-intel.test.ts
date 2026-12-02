import { describe, expect, it } from "vitest";
import {
  DEFAULT_INTEL_CONFIG,
  LAST_SEEN_SECTOR_DELAY_MS,
  boardSighting,
  informantCost,
  informantHoursValid,
  lastSeenAge,
  mergeStoredIntelConfig,
  validateIntelConfig,
  visibleSighting,
  watchReportsEntrant,
} from "../sector-intel.js";

const H = 3_600_000;
const now = new Date("2026-10-07T12:00:00Z");
const ago = (ms: number) => new Date(now.getTime() - ms);

describe("intel config", () => {
  it("defaults validate; partial rows merge field-by-field", () => {
    expect(validateIntelConfig(DEFAULT_INTEL_CONFIG)).toEqual([]);
    const merged = mergeStoredIntelConfig({ informant: { costPerHour: 500 } as never });
    expect(merged.informant.costPerHour).toBe(500);
    expect(merged.informant.maxHours).toBe(DEFAULT_INTEL_CONFIG.informant.maxHours);
    expect(validateIntelConfig(merged)).toEqual([]);
    expect(mergeStoredIntelConfig(null)).toEqual(DEFAULT_INTEL_CONFIG);
  });

  it("rejects broken knobs", () => {
    expect(validateIntelConfig({ ...DEFAULT_INTEL_CONFIG, alertCooldownMinutes: 0 }).length).toBeGreaterThan(0);
    expect(validateIntelConfig(mergeStoredIntelConfig({ informant: { minHours: 30, maxHours: 2 } as never })).length).toBeGreaterThan(0);
    expect(validateIntelConfig(mergeStoredIntelConfig({ informant: { anyoneMultiplier: 0.5 } as never })).length).toBeGreaterThan(0);
  });

  it("prices named vs anyone, and bounds hours", () => {
    const c = DEFAULT_INTEL_CONFIG.informant;
    expect(informantCost(c, 4, true)).toBe(c.costPerHour * 4);
    expect(informantCost(c, 4, false)).toBe(c.costPerHour * 4 * c.anyoneMultiplier);
    expect(informantHoursValid(c, c.minHours)).toBe(true);
    expect(informantHoursValid(c, c.maxHours + 1)).toBe(false);
    expect(informantHoursValid(c, 1.5)).toBe(false);
  });
});

describe("watchReportsEntrant", () => {
  const base = {
    ownerPlayerId: "o",
    ownerCorpId: "c1",
    entrantPlayerId: "e",
    entrantCorpId: "c2",
    namedTargetPlayerId: null,
    entrantCloaked: false,
    ownerSeesCloaks: false,
  };
  it("never reports yourself", () => expect(watchReportsEntrant({ ...base, entrantPlayerId: "o" })).toBe(false));
  it("reports strangers to an anyone-watch", () => expect(watchReportsEntrant(base)).toBe(true));
  it("skips corp-mates on an anyone-watch but not a named one", () => {
    expect(watchReportsEntrant({ ...base, entrantCorpId: "c1" })).toBe(false);
    expect(watchReportsEntrant({ ...base, entrantCorpId: "c1", namedTargetPlayerId: "e" })).toBe(true);
  });
  it("named watches report only the mark", () => expect(watchReportsEntrant({ ...base, namedTargetPlayerId: "x" })).toBe(false));
  it("cloaks beat the watch unless the owner sees through them", () => {
    expect(watchReportsEntrant({ ...base, entrantCloaked: true })).toBe(false);
    expect(watchReportsEntrant({ ...base, entrantCloaked: true, ownerSeesCloaks: true })).toBe(true);
  });
  it("null corps never match each other", () => expect(watchReportsEntrant({ ...base, ownerCorpId: null, entrantCorpId: null })).toBe(true));
});

describe("last seen", () => {
  it("buckets age and goes cold after 3 days", () => {
    expect(lastSeenAge(ago(10 * 60_000), now)).toBe("under_1h");
    expect(lastSeenAge(ago(2 * H), now)).toBe("under_6h");
    expect(lastSeenAge(ago(7 * H), now)).toBe("under_24h");
    expect(lastSeenAge(ago(48 * H), now)).toBe("under_3d");
    expect(lastSeenAge(ago(73 * H), now)).toBeNull();
  });

  it("only cloak-seeing viewers get the newer cloaked sighting", () => {
    const open = { sectorNumber: 4, at: ago(2 * H) };
    const cloaked = { sectorNumber: 9, at: ago(H) };
    expect(visibleSighting(open, cloaked, false)).toBe(open);
    expect(visibleSighting(open, cloaked, true)).toBe(cloaked);
    expect(visibleSighting(null, cloaked, false)).toBeNull();
    expect(visibleSighting({ sectorNumber: 4, at: ago(10) }, cloaked, true)!.sectorNumber).toBe(4);
  });
});

describe("board sighting (#500: a trail, not a feed)", () => {
  it("publishes a sector only once the sighting is an hour old; younger is just 'seen recently'", () => {
    const fresh = { sectorNumber: 4, at: ago(LAST_SEEN_SECTOR_DELAY_MS - 1) };
    expect(boardSighting(fresh, null, false, now)).toEqual({ published: null, seenRecently: true });
    const ripe = { sectorNumber: 4, at: ago(LAST_SEEN_SECTOR_DELAY_MS) };
    expect(boardSighting(ripe, null, false, now)).toEqual({ published: ripe, seenRecently: false });
    expect(boardSighting(null, null, true, now)).toEqual({ published: null, seenRecently: false });
  });

  it("a cloak-seer with a fresh cloaked sighting still gets the older open trail, plus the recent flag", () => {
    const open = { sectorNumber: 4, at: ago(3 * H) };
    const cloaked = { sectorNumber: 9, at: ago(10 * 60_000) };
    expect(boardSighting(open, cloaked, true, now)).toEqual({ published: open, seenRecently: true });
    // A blind viewer never learns of the cloaked arrival at all.
    expect(boardSighting(open, cloaked, false, now)).toEqual({ published: open, seenRecently: false });
  });
});
