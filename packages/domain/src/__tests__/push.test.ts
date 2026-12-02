/**
 * Push decision core (gap #42/#43) — every branch of `decidePush`, zero
 * network, zero database, injected clock.
 *
 * The first describe block is the one that matters most: THE PIPELINE SHIPS
 * INERT. If `nothing sends while disabled` ever goes red, the change that
 * broke it is a production incident waiting for a deploy.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PUSH_CONFIG,
  DEFAULT_PUSH_SETTINGS,
  FCM_DEAD_TOKEN_CODES,
  PUSH_EVENT_TYPES,
  PUSH_RULES,
  decidePush,
  normalizePushPlatform,
  normalizePushSettings,
  pushConfig,
  pushRuleFor,
  tokenFate,
  validatePushConfig,
  withinQuietHours,
  type PushConfig,
  type PushEventInput,
  type PushRecipientInput,
} from "../push.js";

const NOW = new Date("2026-08-05T15:00:00.000Z"); // 15:00 UTC — outside any default quiet window
const ARMED: PushConfig = { ...DEFAULT_PUSH_CONFIG, enabled: true };

const recipient = (over: Partial<PushRecipientInput> = {}): PushRecipientInput => ({
  userId: "uid-1",
  prefs: {},
  settings: {},
  presenceLastSeenAt: null,
  recentSends: [],
  ...over,
});

const destroyed: PushEventInput = {
  eventType: "ShipDestroyed",
  playerId: "player-1",
  galaxyId: "gal-1",
  payload: { cause: "combat", sectorNumber: 1, podChoicePending: false },
};

const decide = (over: { config?: PushConfig; event?: PushEventInput; recipient?: PushRecipientInput; now?: Date } = {}) =>
  decidePush({
    config: over.config ?? ARMED,
    event: over.event ?? destroyed,
    recipient: over.recipient ?? recipient(),
    now: over.now ?? NOW,
  });

// ---------------------------------------------------------------------------

describe("the inert ship", () => {
  it("nothing sends while disabled — the shipped default", () => {
    expect(DEFAULT_PUSH_CONFIG.enabled).toBe(false);
    expect(decide({ config: DEFAULT_PUSH_CONFIG })).toEqual({ send: false, reason: "disabled" });
  });

  it("only the literal boolean true arms it (the App Check typo lesson)", () => {
    for (const value of ["true", "TRUE", 1, "yes", {}, [], null]) {
      expect(pushConfig({ enabled: value as unknown }).enabled).toBe(false);
    }
    expect(pushConfig({ enabled: true }).enabled).toBe(true);
  });

  it("a garbage config row reads as OFF, never as louder", () => {
    for (const raw of [null, undefined, 42, "on", [], { enabled: "true", maxPerHour: -5 }]) {
      const config = pushConfig(raw);
      expect(config.enabled).toBe(false);
      expect(config.maxPerHour).toBe(DEFAULT_PUSH_CONFIG.maxPerHour);
    }
  });

  it("validatePushConfig rejects the stringly-typed switch by name", () => {
    expect(validatePushConfig({ enabled: "true" })).toEqual([
      expect.stringContaining("enabled must be a boolean"),
    ]);
    expect(validatePushConfig({})).toEqual([]);
    expect(validatePushConfig(undefined)).toEqual([]);
    expect(validatePushConfig({ enabled: true, maxPerHour: 3 })).toEqual([]);
    expect(validatePushConfig("nope")).toEqual(["push: config must be an object"]);
  });

  it("dryRun is off by default but is a real, separate flag", () => {
    expect(DEFAULT_PUSH_CONFIG.dryRun).toBe(false);
    expect(pushConfig({ enabled: true, dryRun: true })).toMatchObject({ enabled: true, dryRun: true });
  });
});

describe("the allowlist", () => {
  it("is six rules, and every one is well formed", () => {
    expect(PUSH_RULES).toHaveLength(6);
    for (const rule of PUSH_RULES) {
      expect(rule.eventType.length).toBeGreaterThan(0);
      expect(rule.collapseKey.length).toBeGreaterThan(0);
      expect(["personal", "broadcast"]).toContain(rule.lane);
      expect(rule.title({})).toBeTruthy(); // survives an empty payload
      expect(rule.body({})).toBeTruthy();
    }
    expect(PUSH_EVENT_TYPES.length).toBeGreaterThan(0);
  });

  it("exactly ONE broadcast rule exists, and it is the season clock", () => {
    const broadcast = PUSH_RULES.filter((r) => r.lane === "broadcast");
    expect(broadcast.map((r) => r.eventType)).toEqual(["SeasonEndingSoon"]);
  });

  it("high-volume and self-inflicted events are not on it", () => {
    for (const type of [
      "TradeExecuted",
      "PlayerMoved",
      "PlayerWarped",
      "OrdnanceTriggered",
      "BountyPosted",
      "ShipPurchased",
      "GoalTierClaimed",
      "CorpMessagePosted",
      "PlanetClaimed",
      "PvpBattleReported",
      "PlayerAnnouncement",
      "NamedNpcSighted",
    ]) {
      expect(pushRuleFor(type, {})).toBeNull();
    }
  });

  it("shares a collapse key where two events tell one story", () => {
    const raid = pushRuleFor("PlanetRaidReport", { role: "defender" });
    const lost = pushRuleFor("PlanetLost", {});
    expect(raid?.collapseKey).toBe(lost?.collapseKey);
  });
});

describe("lane safety — a public event never becomes a personal push", () => {
  it("a personal rule refuses a null player_id row", () => {
    expect(decide({ event: { ...destroyed, playerId: null } })).toEqual({ send: false, reason: "public_event" });
  });

  it("no combination of prefs can talk it into sending", () => {
    const permissive = recipient({ prefs: { pushEnabled: true, combat: true }, presenceLastSeenAt: null });
    expect(decide({ event: { ...destroyed, playerId: null }, recipient: permissive })).toEqual({
      send: false,
      reason: "public_event",
    });
  });

  it("a corp-lane payload is refused before the allowlist is even consulted", () => {
    expect(
      decide({ event: { ...destroyed, payload: { ...(destroyed.payload as object), corpId: "corp-1" } } })
    ).toEqual({ send: false, reason: "corp_lane" });
  });

  it("the broadcast rule refuses a row that names a player", () => {
    const event: PushEventInput = {
      eventType: "SeasonEndingSoon",
      playerId: "player-1",
      galaxyId: "gal-1",
      payload: { seasonName: "Season One", label: "24 hours left" },
    };
    expect(decide({ event })).toEqual({ send: false, reason: "lane_mismatch" });
  });

  it("the broadcast rule sends on the public row it is designed for", () => {
    const event: PushEventInput = {
      eventType: "SeasonEndingSoon",
      playerId: null,
      galaxyId: "gal-1",
      payload: { seasonName: "Season One", label: "24 hours left" },
    };
    const decision = decide({ event });
    expect(decision.send).toBe(true);
    if (decision.send) {
      expect(decision.title).toContain("Season One");
      expect(decision.category).toBe("seasonCountdown");
    }
  });
});

describe("payload narrowing", () => {
  it("CombatResolved pushes the DEFENDER's copy and ignores the attacker's", () => {
    const base = { eventType: "CombatResolved", playerId: "p", galaxyId: "g" } as const;
    const defenderCopy = { ...base, payload: { kind: "pvp", winner: "attacker", attackerPlayerId: "a", attackerHandle: "Blackjack" } };
    const attackerCopy = { ...base, payload: { kind: "pvp", winner: "attacker", defenderPlayerId: "d", defenderHandle: "Mark" } };
    const hit = decide({ event: defenderCopy });
    expect(hit.send).toBe(true);
    if (hit.send) expect(hit.body).toContain("Blackjack");
    expect(decide({ event: attackerCopy })).toEqual({ send: false, reason: "payload_mismatch" });
  });

  it("PlanetRaidReport pushes the defender and corp mates, not the raider", () => {
    const base = { eventType: "PlanetRaidReport", playerId: "p", galaxyId: "g" } as const;
    const defender = decide({
      event: {
        ...base,
        payload: { role: "defender", planetName: "Hollow", attackerHandle: "Jakub", garrisonBefore: 40, garrisonAfter: 12 },
      },
    });
    expect(defender.send).toBe(true);
    if (defender.send) {
      expect(defender.title).toContain("Jakub");
      expect(defender.body).toContain("Jakub");
    }
    const corp = decide({
      event: { ...base, payload: { role: "corp", planetName: "Hollow", attackerHandle: "Sauce", garrisonBefore: 40, garrisonAfter: 12 } },
    });
    expect(corp.send).toBe(true);
    if (corp.send) expect(corp.title).toContain("Sauce");
    expect(decide({ event: { ...base, payload: { role: "attacker", planetName: "Hollow" } } })).toEqual({
      send: false,
      reason: "payload_mismatch",
    });
  });

  it("an unknown event type is 'not_allowlisted', not 'payload_mismatch'", () => {
    expect(decide({ event: { ...destroyed, eventType: "TradeExecuted" } })).toEqual({
      send: false,
      reason: "not_allowlisted",
    });
  });

  it("copy survives a hostile payload (wrong types, missing keys)", () => {
    const decision = decide({
      event: { ...destroyed, payload: { cause: 42, sectorNumber: "nope", extra: { deep: true } } },
    });
    expect(decision.send).toBe(true);
    if (decision.send) {
      expect(decision.title).toBe("Your ship was destroyed");
      expect(decision.body).toContain("combat"); // fell back
    }
  });
});

describe("player control", () => {
  it("the master switch off is honored", () => {
    expect(decide({ recipient: recipient({ prefs: { pushEnabled: false } }) })).toEqual({
      send: false,
      reason: "master_off",
    });
  });

  it("a category opt-out is honored", () => {
    expect(decide({ recipient: recipient({ prefs: { combat: false } }) })).toEqual({ send: false, reason: "opted_out" });
  });

  it("opt-out semantics: a missing key means enabled", () => {
    expect(decide({ recipient: recipient({ prefs: {} }) }).send).toBe(true);
    expect(decide({ recipient: recipient({ prefs: { economy: false } }) }).send).toBe(true); // wrong category
  });

  it("the master switch beats an explicitly-enabled category", () => {
    expect(decide({ recipient: recipient({ prefs: { pushEnabled: false, combat: true } }) })).toEqual({
      send: false,
      reason: "master_off",
    });
  });
});

describe("quiet hours", () => {
  const quiet = (over: Partial<{ enabled: boolean; startHour: number; endHour: number; utcOffsetMinutes: number }>) => ({
    quietHours: { ...DEFAULT_PUSH_SETTINGS.quietHours, ...over },
  });

  it("are off until a player turns them on", () => {
    expect(DEFAULT_PUSH_SETTINGS.quietHours.enabled).toBe(false);
    expect(withinQuietHours(new Date("2026-08-05T03:00:00Z"), DEFAULT_PUSH_SETTINGS.quietHours)).toBe(false);
  });

  it("wrap past midnight", () => {
    const q = { enabled: true, startHour: 22, endHour: 7, utcOffsetMinutes: 0 };
    expect(withinQuietHours(new Date("2026-08-05T23:30:00Z"), q)).toBe(true);
    expect(withinQuietHours(new Date("2026-08-05T03:00:00Z"), q)).toBe(true);
    expect(withinQuietHours(new Date("2026-08-05T07:00:00Z"), q)).toBe(false);
    expect(withinQuietHours(new Date("2026-08-05T21:59:00Z"), q)).toBe(false);
  });

  it("handle a same-day window", () => {
    const q = { enabled: true, startHour: 9, endHour: 17, utcOffsetMinutes: 0 };
    expect(withinQuietHours(new Date("2026-08-05T12:00:00Z"), q)).toBe(true);
    expect(withinQuietHours(new Date("2026-08-05T18:00:00Z"), q)).toBe(false);
  });

  it("respect the player's UTC offset", () => {
    // 03:00 UTC is 23:00 the previous day in US Eastern (−240).
    const q = { enabled: true, startHour: 22, endHour: 7, utcOffsetMinutes: -240 };
    expect(withinQuietHours(new Date("2026-08-05T03:00:00Z"), q)).toBe(true);
    // 15:00 UTC is 11:00 Eastern — awake.
    expect(withinQuietHours(new Date("2026-08-05T15:00:00Z"), q)).toBe(false);
  });

  it("start === end reads as disabled, never as a 24h blackout", () => {
    expect(withinQuietHours(new Date("2026-08-05T12:00:00Z"), { enabled: true, startHour: 8, endHour: 8, utcOffsetMinutes: 0 })).toBe(false);
  });

  it("silence the decision when the player is inside the window", () => {
    const night = new Date("2026-08-06T02:00:00.000Z");
    expect(decide({ now: night, recipient: recipient({ settings: quiet({ enabled: true }) }) })).toEqual({
      send: false,
      reason: "quiet_hours",
    });
    expect(decide({ now: night, recipient: recipient({ settings: quiet({ enabled: false }) }) }).send).toBe(true);
  });

  it("normalize garbage back to the safe default", () => {
    expect(normalizePushSettings(null)).toEqual(DEFAULT_PUSH_SETTINGS);
    expect(normalizePushSettings({ quietHours: "yes" })).toEqual(DEFAULT_PUSH_SETTINGS);
    expect(normalizePushSettings({ quietHours: { enabled: true, startHour: 99, endHour: -3, utcOffsetMinutes: 99_999 } })).toEqual({
      quietHours: { enabled: true, startHour: 22, endHour: 7, utcOffsetMinutes: 0 },
    });
  });
});

describe("presence", () => {
  it("stays silent when the player is in the app", () => {
    const justSeen = new Date(NOW.getTime() - 30_000);
    expect(decide({ recipient: recipient({ presenceLastSeenAt: justSeen }) })).toEqual({ send: false, reason: "present" });
  });

  it("sends once presence has gone stale past the grace", () => {
    const stale = new Date(NOW.getTime() - DEFAULT_PUSH_CONFIG.awayGraceMs - 1_000);
    expect(decide({ recipient: recipient({ presenceLastSeenAt: stale }) }).send).toBe(true);
  });

  it("sends when the player has never connected", () => {
    expect(decide({ recipient: recipient({ presenceLastSeenAt: null }) }).send).toBe(true);
  });
});

describe("coalescing and rate limiting", () => {
  it("one push per collapse key per window — the 40-events-in-a-tick case", () => {
    const recent = [{ collapseKey: "combat-loss", sentAt: new Date(NOW.getTime() - 60_000) }];
    expect(decide({ recipient: recipient({ recentSends: recent }) })).toEqual({ send: false, reason: "coalesced" });
  });

  it("a DIFFERENT collapse key is not coalesced", () => {
    const recent = [{ collapseKey: "limpet", sentAt: new Date(NOW.getTime() - 60_000) }];
    expect(decide({ recipient: recipient({ recentSends: recent }) }).send).toBe(true);
  });

  it("the window expires", () => {
    const old = [{ collapseKey: "combat-loss", sentAt: new Date(NOW.getTime() - DEFAULT_PUSH_CONFIG.coalesceWindowMs - 1_000) }];
    expect(decide({ recipient: recipient({ recentSends: old }) }).send).toBe(true);
  });

  it("losing a planet and being raided on it inside the window is ONE buzz", () => {
    const raid: PushEventInput = { eventType: "PlanetRaidReport", playerId: "p", galaxyId: "g", payload: { role: "defender", planetName: "Hollow" } };
    const lost: PushEventInput = { eventType: "PlanetLost", playerId: "p", galaxyId: "g", payload: { planetName: "Hollow", capturedByHandle: "Vex" } };
    const first = decide({ event: raid });
    expect(first.send).toBe(true);
    if (!first.send) return;
    const after = recipient({ recentSends: [{ collapseKey: first.collapseKey, sentAt: NOW }] });
    expect(decide({ event: lost, recipient: after })).toEqual({ send: false, reason: "coalesced" });
  });

  it("the hourly ceiling holds even across distinct collapse keys", () => {
    const recent = Array.from({ length: DEFAULT_PUSH_CONFIG.maxPerHour }, (_, i) => ({
      collapseKey: `other-${i}`,
      sentAt: new Date(NOW.getTime() - (i + 1) * 60_000),
    }));
    expect(decide({ recipient: recipient({ recentSends: recent }) })).toEqual({ send: false, reason: "rate_limited" });
  });

  it("sends older than an hour do not count against the ceiling", () => {
    const recent = Array.from({ length: DEFAULT_PUSH_CONFIG.maxPerHour }, (_, i) => ({
      collapseKey: `other-${i}`,
      sentAt: new Date(NOW.getTime() - 3_600_000 - (i + 1) * 60_000),
    }));
    expect(decide({ recipient: recipient({ recentSends: recent }) }).send).toBe(true);
  });

  it("an operator can mute one event type without a redeploy", () => {
    const muted = { ...ARMED, mutedEventTypes: ["ShipDestroyed"] };
    expect(decide({ config: muted })).toEqual({ send: false, reason: "muted" });
    expect(decide({ config: { ...ARMED, mutedEventTypes: ["LimpetAttached"] } }).send).toBe(true);
  });
});

describe("the sent message", () => {
  it("carries a data block the client can route on", () => {
    const decision = decide();
    expect(decision.send).toBe(true);
    if (!decision.send) return;
    expect(decision.data).toMatchObject({ eventType: "ShipDestroyed", collapseKey: "combat-loss", category: "combat", galaxyId: "gal-1" });
    // FCM `data` must be all-strings.
    for (const value of Object.values(decision.data)) expect(typeof value).toBe("string");
  });
});

describe("token lifecycle", () => {
  it("prunes provably dead registrations", () => {
    for (const code of FCM_DEAD_TOKEN_CODES) {
      expect(tokenFate({ ok: false, errorCode: code })).toBe("prune");
    }
  });

  it("strikes — never deletes — on a transient or unknown error", () => {
    expect(tokenFate({ ok: false, errorCode: "UNAVAILABLE" })).toBe("strike");
    expect(tokenFate({ ok: false, errorCode: "INTERNAL" })).toBe("strike");
    expect(tokenFate({ ok: false })).toBe("strike");
    expect(tokenFate({ ok: false, errorCode: null })).toBe("strike");
  });

  it("keeps a delivered token", () => {
    expect(tokenFate({ ok: true })).toBe("keep");
  });

  it("normalizes the platform tag", () => {
    expect(normalizePushPlatform("android")).toBe("android");
    expect(normalizePushPlatform("web")).toBe("web");
    expect(normalizePushPlatform("ios")).toBe("ios");
    expect(normalizePushPlatform("Android")).toBe("unknown");
    expect(normalizePushPlatform(undefined)).toBe("unknown");
  });
});
