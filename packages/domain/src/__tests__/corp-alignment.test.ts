/**
 * Corp alignment mechanics — the pure half (spec v0.1, APPROVED 2026-08-04).
 *
 * The spec's §11 invariants that live in the domain: the banner never enters
 * the pricing or combat paths (§11.1–2), the membership ceiling (§11.4), the
 * drift lifecycle and the leader exception (§11.5–6), flip gating (§11.7),
 * territory (§11.8), the hold cap (§11.9), the levy (§11.10), and — the one
 * that guards all of them — the kill switch (§11.11).
 */
import { describe, expect, it } from "vitest";
import {
  CORP_ALIGNMENTS,
  DEFAULT_CAPTURE_CONFIG,
  DEFAULT_CORP_ALIGNMENT_CONFIG,
  DEFAULT_FACTION_CONFIG,
  bannerAllowsMember,
  bannerAllowsPort,
  bannerFlipQuote,
  bannerStatusFor,
  conflictingHolds,
  corpHoldCap,
  corpJoinTolerance,
  driftActionFor,
  driftGraceMs,
  heldPortLevyPp,
  heldPortTaxRate,
  isCorpAlignment,
  portPriceModifiers,
  toCorpAlignment,
  validateCorpAlignmentConfig,
  type CorpAlignment,
  type CorpAlignmentConfig,
} from "../index.js";

/** The shipped config, switched ON — what a season looks like after §9 step 5. */
const ON: CorpAlignmentConfig = { ...DEFAULT_CORP_ALIGNMENT_CONFIG, enabled: true };
const OFF = DEFAULT_CORP_ALIGNMENT_CONFIG;
const TOLERANCE = corpJoinTolerance(ON, DEFAULT_FACTION_CONFIG);

describe("§8 config + §11.12 one enum", () => {
  it("ships DARK — the defaults change nothing until a console write flips them", () => {
    expect(DEFAULT_CORP_ALIGNMENT_CONFIG.enabled).toBe(false);
  });

  it("borrows the hostility ceiling instead of inventing one", () => {
    // joinTolerance is deliberately UNSET in the defaults: it resolves to the
    // factions spec's capital-docking threshold, so ±300 has one home.
    expect(DEFAULT_CORP_ALIGNMENT_CONFIG.joinTolerance).toBeUndefined();
    expect(TOLERANCE).toBe(DEFAULT_FACTION_CONFIG.dockingHostileThreshold);
    expect(TOLERANCE).toBe(300);
    // Setting it IS the deliberate divergence.
    expect(corpJoinTolerance({ ...ON, joinTolerance: 500 }, DEFAULT_FACTION_CONFIG)).toBe(500);
  });

  it("has exactly three banner values and no fourth spelling", () => {
    expect([...CORP_ALIGNMENTS]).toEqual(["federation", "independent", "pirate"]);
    expect(isCorpAlignment("federation")).toBe(true);
    expect(isCorpAlignment("Federation")).toBe(false);
    expect(isCorpAlignment("chaotic")).toBe(false);
    // An unconstrained column read never becomes a fourth value.
    expect(toCorpAlignment("chaotic")).toBe("independent");
    expect(toCorpAlignment(null)).toBe("independent");
    expect(toCorpAlignment("pirate")).toBe("pirate");
  });

  it("validates the shipped defaults clean and rejects every out-of-range knob", () => {
    expect(validateCorpAlignmentConfig(DEFAULT_CORP_ALIGNMENT_CONFIG, DEFAULT_CAPTURE_CONFIG.occupationLevyPp)).toEqual([]);
    const bad = (patch: Partial<CorpAlignmentConfig>) =>
      validateCorpAlignmentConfig({ ...ON, ...patch } as CorpAlignmentConfig, DEFAULT_CAPTURE_CONFIG.occupationLevyPp).join();
    expect(bad({ joinTolerance: 1001 })).toContain("joinTolerance");
    expect(bad({ joinTolerance: -1 })).toContain("joinTolerance");
    expect(bad({ driftGraceTicks: 0 })).toContain("driftGraceTicks");
    expect(bad({ driftGraceTicks: 1.5 })).toContain("driftGraceTicks");
    expect(bad({ flipFee: -1 })).toContain("flipFee");
    expect(bad({ flipCooldownHours: -1 })).toContain("flipCooldownHours");
    expect(bad({ committedHoldBonus: 4 })).toContain("committedHoldBonus");
    expect(bad({ committedHoldBonus: -1 })).toContain("committedHoldBonus");
    expect(bad({ hostileLevyPp: 0.5 })).toContain("hostileLevyPp");
  });

  it("refuses a hostile levy that undercuts the standard occupation levy", () => {
    // A "hostile" levy cheaper than what a neutral pays is a config bug, not
    // a tuning choice — the whole point of §5.3 is that hostiles pay MORE.
    const errors = validateCorpAlignmentConfig({ ...ON, hostileLevyPp: 0.005 }, DEFAULT_CAPTURE_CONFIG.occupationLevyPp);
    expect(errors.join()).toContain("never undercuts");
    // Exactly equal is fine (a season that flattens the difference).
    expect(validateCorpAlignmentConfig({ ...ON, hostileLevyPp: 0.01 }, 0.01)).toEqual([]);
  });
});

describe("§3.1 membership ceiling — both directions", () => {
  it("a Federation banner refuses records at or past −tolerance, and only those", () => {
    expect(bannerAllowsMember("federation", 1000, TOLERANCE)).toBe(true);
    expect(bannerAllowsMember("federation", 0, TOLERANCE)).toBe(true);
    // The boundary value itself PASSES (§11.4).
    expect(bannerAllowsMember("federation", -300, TOLERANCE)).toBe(true);
    expect(bannerAllowsMember("federation", -301, TOLERANCE)).toBe(false);
    expect(bannerAllowsMember("federation", -1000, TOLERANCE)).toBe(false);
  });

  it("a Pirate banner is the exact mirror", () => {
    expect(bannerAllowsMember("pirate", -1000, TOLERANCE)).toBe(true);
    expect(bannerAllowsMember("pirate", 300, TOLERANCE)).toBe(true);
    expect(bannerAllowsMember("pirate", 301, TOLERANCE)).toBe(false);
    expect(bannerAllowsMember("pirate", 1000, TOLERANCE)).toBe(false);
  });

  it("independent never refuses anyone, at any alignment", () => {
    for (const a of [-1000, -301, 0, 301, 1000]) {
      expect(bannerAllowsMember("independent", a, TOLERANCE)).toBe(true);
    }
  });

  it("is NOT membership-grade — you need not be a hero to fly a Federation flag", () => {
    // ±500 is the factions spec's membership threshold; the banner ceiling is
    // deliberately looser so ordinary neutrals can join either side.
    expect(bannerAllowsMember("federation", -400, DEFAULT_FACTION_CONFIG.memberAlignment)).toBe(true);
    expect(bannerAllowsMember("federation", -400, TOLERANCE)).toBe(false);
  });
});

describe("§5.1 territory — the banner gates HOLDING, never attacking", () => {
  it("a committed banner may not hold the opposing faction's archetypes", () => {
    expect(bannerAllowsPort("federation", "pirate")).toBe(false);
    expect(bannerAllowsPort("federation", "pirate_haven")).toBe(false);
    expect(bannerAllowsPort("pirate", "federation")).toBe(false);
    expect(bannerAllowsPort("pirate", "stardock")).toBe(false);
  });

  it("its own side and every neutral archetype are always allowed", () => {
    expect(bannerAllowsPort("federation", "federation")).toBe(true);
    expect(bannerAllowsPort("federation", "stardock")).toBe(true);
    expect(bannerAllowsPort("pirate", "pirate")).toBe(true);
    expect(bannerAllowsPort("pirate", "pirate_haven")).toBe(true);
    for (const banner of CORP_ALIGNMENTS) {
      // merchant_exchange is deliberately neutral; so is every ordinary port.
      expect(bannerAllowsPort(banner, "merchant_exchange")).toBe(true);
      expect(bannerAllowsPort(banner, "industrial")).toBe(true);
      expect(bannerAllowsPort(banner, "blackmarket")).toBe(true); // smuggling stack owns this one
    }
  });

  it("independent holds anything it can capture", () => {
    for (const a of ["pirate", "federation", "stardock", "pirate_haven"]) {
      expect(bannerAllowsPort("independent", a)).toBe(true);
    }
  });

  it("conflictingHolds names each offending archetype once", () => {
    expect(conflictingHolds("federation", ["industrial", "pirate", "pirate", "pirate_haven"])).toEqual([
      "pirate",
      "pirate_haven",
    ]);
    expect(conflictingHolds("independent", ["pirate", "federation"])).toEqual([]);
  });
});

describe("§5.2 hold cap — the one numeric perk, and it's a trade", () => {
  it("a committed banner is worth exactly +1 slot; independent is unchanged", () => {
    const cap = (members: number, alignment: CorpAlignment) =>
      corpHoldCap(DEFAULT_CAPTURE_CONFIG, members, { alignment, config: ON });
    // Base = max(1, 1 + floor(members/3)) (#361 holdCapBase).
    expect(corpHoldCap(DEFAULT_CAPTURE_CONFIG, 9)).toBe(4);
    expect(cap(9, "independent")).toBe(4);
    expect(cap(9, "federation")).toBe(5);
    expect(cap(9, "pirate")).toBe(5);
    // The floor is raised too — a 1-member corp holds 2 under a banner.
    expect(cap(1, "federation")).toBe(2);
  });

  it("alt-corp laundering stays uneconomic: a 1-member corp still holds ~1 port", () => {
    // §7: founding costs 50k and is level-gated; a solo corp gains one slot,
    // not a licence to hold every archetype. The bonus needs the same
    // membership ceiling that makes recruiting hard.
    expect(corpHoldCap(DEFAULT_CAPTURE_CONFIG, 1, { alignment: "pirate", config: ON })).toBe(2);
    expect(corpHoldCap(DEFAULT_CAPTURE_CONFIG, 1)).toBe(1);
  });
});

describe("§5.3 occupation levy — the banner at the till", () => {
  const base = 0.05;
  const levy = (traderSide: "federation" | "pirate" | "neutral", banner: CorpAlignment, config = ON) =>
    heldPortTaxRate(DEFAULT_CAPTURE_CONFIG, base, false, { holderBanner: banner, traderSide, config });

  it("waives the levy for a same-side trader and raises it for an opposite-side one", () => {
    expect(levy("federation", "federation")).toBeCloseTo(base); // waived
    expect(levy("pirate", "pirate")).toBeCloseTo(base);
    expect(levy("federation", "pirate")).toBeCloseTo(base + 0.02);
    expect(levy("pirate", "federation")).toBeCloseTo(base + 0.02);
  });

  it("neutral traders and independent holders keep today's +1pp exactly", () => {
    expect(levy("neutral", "federation")).toBeCloseTo(base + DEFAULT_CAPTURE_CONFIG.occupationLevyPp);
    expect(levy("neutral", "independent")).toBeCloseTo(base + DEFAULT_CAPTURE_CONFIG.occupationLevyPp);
    expect(levy("federation", "independent")).toBeCloseTo(base + DEFAULT_CAPTURE_CONFIG.occupationLevyPp);
  });

  it("members still pay half, whatever the banner — the member branch is untouched", () => {
    for (const banner of CORP_ALIGNMENTS) {
      expect(
        heldPortTaxRate(DEFAULT_CAPTURE_CONFIG, base, true, { holderBanner: banner, traderSide: "pirate", config: ON })
      ).toBeCloseTo(base * DEFAULT_CAPTURE_CONFIG.memberTaxFactor);
    }
  });

  it("only ever RAISES what a hostile pays — it can't break round-trip-loses", () => {
    for (const banner of CORP_ALIGNMENTS) {
      for (const side of ["federation", "pirate", "neutral"] as const) {
        expect(levy(side, banner)).toBeGreaterThanOrEqual(base);
      }
    }
  });

  it("heldPortLevyPp is the single source the tax function reads", () => {
    expect(heldPortLevyPp(ON, 0.01, "federation", "federation")).toBe(0);
    expect(heldPortLevyPp(ON, 0.01, "federation", "pirate")).toBe(0.02);
    expect(heldPortLevyPp(ON, 0.01, "neutral", "pirate")).toBe(0.01);
    expect(heldPortLevyPp(ON, 0.01, "federation", "independent")).toBe(0.01);
  });
});

describe("§4 the flip — fee, cooldown, hold conflict, grandfather", () => {
  const now = new Date("2026-08-04T12:00:00Z");
  const corp = (patch: Partial<Parameters<typeof bannerFlipQuote>[1]> = {}) => ({
    alignment: "independent" as CorpAlignment,
    alignmentChangedAt: null,
    bankCredits: 1_000_000,
    heldArchetypes: [] as string[],
    ...patch,
  });

  it("§9 grandfather: a never-flipped independent corp flips FREE and cooldown-exempt", () => {
    const q = bannerFlipQuote(ON, corp({ bankCredits: 0 }), "federation", now);
    expect(q.free).toBe(true);
    expect(q.fee).toBe(0);
    expect(q.blockedBy).toBeNull(); // an empty bank cannot block a free flip
  });

  it("every later flip costs 250k from the bank and locks for 7 days", () => {
    const flippedAt = new Date(now.getTime() - 1 * 60 * 60 * 1000);
    const q = bannerFlipQuote(ON, corp({ alignment: "federation", alignmentChangedAt: flippedAt }), "pirate", now);
    expect(q.free).toBe(false);
    expect(q.fee).toBe(250_000);
    expect(q.blockedBy).toBe("FLIP_COOLDOWN");
    expect(q.cooldownUntil!.getTime()).toBe(flippedAt.getTime() + 168 * 3_600_000);

    // Past the cooldown it's allowed again.
    const later = new Date(flippedAt.getTime() + 169 * 3_600_000);
    expect(bannerFlipQuote(ON, corp({ alignment: "federation", alignmentChangedAt: flippedAt }), "pirate", later).blockedBy).toBeNull();
  });

  it("the cooldown outlasts BOTH the capture truce and the drift grace, on purpose", () => {
    // §7: a flip can never be a same-siege reaction, and can never outrun a
    // discharge clock the leader started themselves.
    expect(ON.flipCooldownHours).toBeGreaterThan(DEFAULT_CAPTURE_CONFIG.truceHours);
    expect(ON.flipCooldownHours * 3_600_000).toBeGreaterThan(driftGraceMs(ON));
  });

  it("a short bank blocks a paid flip", () => {
    const q = bannerFlipQuote(
      ON,
      corp({ alignment: "federation", alignmentChangedAt: new Date("2020-01-01"), bankCredits: 249_999 }),
      "pirate",
      now
    );
    expect(q.blockedBy).toBe("INSUFFICIENT_BANK");
  });

  it("a conflicting HOLD blocks the flip and names the ports — nothing auto-releases", () => {
    const q = bannerFlipQuote(ON, corp({ heldArchetypes: ["industrial", "pirate"] }), "federation", now);
    expect(q.blockedBy).toBe("HOLD_CONFLICT");
    expect(q.conflicts).toEqual(["pirate"]);
    // Flipping to independent is always clear of territory conflicts.
    expect(bannerFlipQuote(ON, corp({ alignment: "pirate", heldArchetypes: ["pirate"] }), "independent", now).conflicts).toEqual([]);
  });

  it("territoryEnforced=false drops the territory blocker without touching the rest", () => {
    const q = bannerFlipQuote({ ...ON, territoryEnforced: false }, corp({ heldArchetypes: ["pirate"] }), "federation", now);
    expect(q.conflicts).toEqual([]);
    expect(q.blockedBy).toBeNull();
  });

  it("flipping to the banner you already fly is refused", () => {
    expect(bannerFlipQuote(ON, corp({ alignment: "pirate" }), "pirate", now).blockedBy).toBe("SAME_BANNER");
  });

  it("firstFlipFree=false charges even the first flip", () => {
    const q = bannerFlipQuote({ ...ON, firstFlipFree: false }, corp({ bankCredits: 0 }), "federation", now);
    expect(q.free).toBe(false);
    expect(q.blockedBy).toBe("INSUFFICIENT_BANK");
  });
});

describe("§3.3 drift — grace, then discharge", () => {
  const now = new Date("2026-08-04T12:00:00Z");
  const graceAgo = (ms: number) => new Date(now.getTime() - ms);
  const drift = (member: { alignment: number; isLeader?: boolean; outOfBannerSince?: Date | null }, banner: CorpAlignment, config = ON) =>
    driftActionFor(
      config,
      { alignment: member.alignment, isLeader: member.isLeader ?? false, outOfBannerSince: member.outOfBannerSince ?? null },
      banner,
      TOLERANCE,
      now
    );

  it("grace is 12 ticks = 48 hours", () => {
    expect(driftGraceMs(ON)).toBe(48 * 3_600_000);
  });

  it("stamps on the first tick out of tolerance, then waits", () => {
    expect(drift({ alignment: -500 }, "federation")).toBe("stamp");
    // Stamped and still inside the window: nothing happens yet.
    expect(drift({ alignment: -500, outOfBannerSince: graceAgo(47 * 3_600_000) }, "federation")).toBe("none");
  });

  it("clears the stamp the moment the record comes back inside the ceiling", () => {
    expect(drift({ alignment: 0, outOfBannerSince: graceAgo(47 * 3_600_000) }, "federation")).toBe("clear");
    // In tolerance and unstamped is a no-op — no churn on the common case.
    expect(drift({ alignment: 0 }, "federation")).toBe("none");
  });

  it("discharges at EXACTLY driftGraceTicks, not a tick before", () => {
    expect(drift({ alignment: -500, outOfBannerSince: graceAgo(48 * 3_600_000 - 1) }, "federation")).toBe("none");
    expect(drift({ alignment: -500, outOfBannerSince: graceAgo(48 * 3_600_000) }, "federation")).toBe("discharge");
    expect(drift({ alignment: -500, outOfBannerSince: graceAgo(100 * 3_600_000) }, "federation")).toBe("discharge");
  });

  it("§3.3.4 the LEADER is never discharged — the banner comes down instead", () => {
    expect(drift({ alignment: -500, isLeader: true, outOfBannerSince: graceAgo(48 * 3_600_000) }, "federation")).toBe("flip_banner");
    // The leader gets the same warning as anyone else on the way there.
    expect(drift({ alignment: -500, isLeader: true }, "federation")).toBe("stamp");
    // With the knob off the leader simply rides it out — never dissolved.
    const noFlip = { ...ON, leaderDriftFlipsBanner: false };
    expect(drift({ alignment: -500, isLeader: true, outOfBannerSince: graceAgo(48 * 3_600_000) }, "federation", noFlip)).toBe("none");
  });

  it("an independent banner never drifts anyone, ever", () => {
    expect(drift({ alignment: -1000 }, "independent")).toBe("none");
    expect(drift({ alignment: 1000, isLeader: true }, "independent")).toBe("none");
  });

  it("bannerStatusFor reports the clock the client renders", () => {
    const since = graceAgo(10 * 3_600_000);
    const status = bannerStatusFor(ON, { alignment: -500, outOfBannerSince: since }, "federation", TOLERANCE);
    expect(status.inTolerance).toBe(false);
    expect(status.dischargeAt!.getTime()).toBe(since.getTime() + 48 * 3_600_000);
    // In tolerance ⇒ no discharge date, even if a stale stamp lingers.
    expect(bannerStatusFor(ON, { alignment: 0, outOfBannerSince: since }, "federation", TOLERANCE).dischargeAt).toBeNull();
  });
});

describe("§11.11 KILL SWITCH — with enabled=false the game is exactly v2.0.8", () => {
  const now = new Date("2026-08-04T12:00:00Z");

  it("the hold cap gains nothing", () => {
    for (const alignment of CORP_ALIGNMENTS) {
      expect(corpHoldCap(DEFAULT_CAPTURE_CONFIG, 9, { alignment, config: OFF })).toBe(
        corpHoldCap(DEFAULT_CAPTURE_CONFIG, 9)
      );
    }
  });

  it("the levy is the plain +1pp for every side/banner pair", () => {
    for (const banner of CORP_ALIGNMENTS) {
      for (const side of ["federation", "pirate", "neutral"] as const) {
        expect(heldPortTaxRate(DEFAULT_CAPTURE_CONFIG, 0.05, false, { holderBanner: banner, traderSide: side, config: OFF })).toBeCloseTo(
          heldPortTaxRate(DEFAULT_CAPTURE_CONFIG, 0.05, false)
        );
      }
    }
  });

  it("no flip is ever legal", () => {
    const q = bannerFlipQuote(
      OFF,
      { alignment: "independent", alignmentChangedAt: null, bankCredits: 10_000_000, heldArchetypes: [] },
      "federation",
      now
    );
    expect(q.blockedBy).toBe("DISABLED");
  });

  it("nobody drifts and nobody is discharged", () => {
    expect(
      driftActionFor(OFF, { alignment: -1000, isLeader: false, outOfBannerSince: new Date("2020-01-01") }, "federation", TOLERANCE, now)
    ).toBe("none");
  });

  it("bannerStatusFor reports everyone in tolerance", () => {
    const status = bannerStatusFor(OFF, { alignment: -1000, outOfBannerSince: new Date("2020-01-01") }, "federation", TOLERANCE);
    expect(status).toEqual({ inTolerance: true, outOfBannerSince: null, dischargeAt: null });
  });
});

describe("§11.1 the banner NEVER touches pricing — no second alignment ladder", () => {
  it("portPriceModifiers is bit-identical whatever banner a player flies", () => {
    // The proof is structural: portPriceModifiers takes NO corp argument at
    // all, so a banner cannot reach it. This asserts the shape holds — if
    // anyone ever adds a corp parameter, this test is where they'll notice.
    for (const archetype of ["stardock", "pirate_haven", "federation", "pirate", "merchant_exchange", "industrial"]) {
      const baseline = portPriceModifiers({ alignment: -700, guildStanding: 500 }, archetype);
      // Same inputs, three "banners" — there is nowhere to put one.
      for (const _banner of CORP_ALIGNMENTS) {
        expect(portPriceModifiers({ alignment: -700, guildStanding: 500 }, archetype)).toEqual(baseline);
      }
    }
    expect(portPriceModifiers.length).toBeLessThanOrEqual(4); // player, archetype, config, tuning
  });
});
