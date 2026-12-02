/**
 * Feed curation — the outbox is the ENGINE bus (goal dispatch, mission
 * progression, export sinks); the player-facing feed shows only these story
 * types. One copy: the game feed query filters on it, and the mobile
 * describeEvent renderer should track it (an event type added here needs a
 * client description).
 */
export const FEED_EVENT_TYPES = [
  // Public galaxy stories (playerId null on the outbox row)
  "PlayerJoined",
  "PlanetClaimed",
  "PlanetCaptured",
  "PortCaptured",
  "PortReverted", // upkeep tick: a held port shakes off its occupiers
  "SeasonEnded",
  "SeasonAwardsGranted", // ceremony headline + category winners
  "LandmarkDepleted",
  "NamedNpcSighted",
  "NamedNpcDefeated",
  "NamedNpcRobbed", // a merchant prince gets shaken down — galaxy news
  "PlayerCommissioned", // epic hull granted by an epic goal claim
  "PvpBattleReported", // every resolved PvP battle makes the galaxy news
  "ShipCommissioned", // tier 3+ hull purchase — capital-class news
  "PlayerArrestedAtDock",
  /**
   * A port was RAZED off the map (capture spec §3.4). PUBLIC (playerId null,
   * no corpId) — razing removes a permanent fixture every captain in the
   * galaxy trades at, and it used to be reported ONLY to the razer's private
   * lane: the one map-altering act with no witness and no name attached.
   * `PortCaptured` has always been public; this is its missing sibling.
   */
  "PortDestroyed",
  // A captain shoots out someone else's nav beacon (v1 posted this publicly
  // AND privately to the owner; v2 posts the ONE public story — the owner
  // reads the same line, and a second private row of the same type would
  // simply double in their feed).
  "BeaconDestroyed",
  // Corp alignment spec §4.1: a corp changing sides is galaxy news. The
  // corp id rides as `bannerCorpId` — a `corpId` key would trip live.ts's
  // corp-lane restriction and confine this public story to its own members.
  "CorpBannerChanged",
  "HonoredArrival",
  // A player buying the galaxy's ear (meta-social: paid, gated, moderated).
  // ALWAYS emitted with playerId null — the whole point is that everyone
  // reads it. The author rides in the payload as `playerId`/`handle`, which
  // is also what the report path and the console review surface key off.
  "PlayerAnnouncement",
  "AdminAnnouncement",
  "VersionUpdate",
  // Private channel (playerId-scoped rows of these types)
  "TradingPostRobbed", // private-to-victim: the planet owner hears about the till
  "CombatResolved",
  "FleetCombatResolved",
  "ContrabandSeized",
  "LimpetAttached",
  "LimpetsSwept",
  "BountyClaimsRedeemed",
  // Corp alignment spec §3.3 — the drift lifecycle, private to the member.
  // Being warned, cleared, or thrown out of a crew is never public; the
  // officers learn it through the corp-lane `CorpRosterChanged` signal,
  // which is deliberately NOT a feed type.
  "CorpBannerDrift",
  "CorpBannerCleared",
  "CorpMemberDischarged",
  "MercsDeserted", // the retinue walked — unpaid, expired, or beaten
  // Season countdown (v1 seasonCountdownSystem): PUBLIC — the season end
  // wipes everything but cosmetic prestige, so the galaxy gets warning shots.
  "SeasonEndingSoon",
  // --- Progression brags (gap #25) -----------------------------------------
  // v1 posted a PUBLIC story for every goal-tier claim, every streak
  // milestone and every bounty collection; v2 shipped goals/streaks silent
  // and bounty redemption private, so the feed never celebrated anyone.
  // All three go on the public lane (playerId null) and carry NO `corpId` —
  // that key would confine a galaxy-wide story to one corp's lane in live.ts.
  "GoalTierClaimed",
  "StreakMilestoneReached",
  // Public SIBLING of the private `BountyClaimsRedeemed` receipt: the galaxy
  // learns a hunter cashed heads at a registry, the hunter keeps the exact
  // payout. Same split the PvP pair already uses (public PvpBattleReported +
  // private CombatResolved), and it keeps exact wealth off the public wire —
  // the rule the leaderboard projection enforces too.
  "BountyClaimsPaidOut",
  /**
   * A captain changed their name (gap #35). PUBLIC (playerId null) and
   * load-bearing, not decoration: every denormalized handle copy and every
   * older feed payload keeps the OLD name by design, so this story is the
   * one place the galaxy can connect "Smuggler" to whoever they are now.
   */
  "CaptainRenamed",
  /**
   * A minefield destroyed a ship. PUBLIC (playerId null, no corpId).
   *
   * Mine kills used to write only the victim's private `OrdnanceTriggered`,
   * with the layer's identity absent from the payload — so the cheapest way
   * to kill a captain was also the only one that left no public record and
   * no name. PvP has `PvpBattleReported`; ordnance now has this.
   */
  "ShipMined",
  /**
   * PRIVATE to the captain who laid the minefield: someone hit it, what it
   * did, and how many mines are left. Mines were the only kill path that
   * told the killer nothing — combat writes a private receipt to both
   * participants — and a field is spent as it fires, so its owner had no
   * way to know it was running out short of flying back to scan.
   */
  "OrdnanceFieldReport",
  /**
   * PRIVATE to the captain whose deployed field was shot off the map by
   * `ordnance.attack`. The attacker got a receipt; the owner got nothing and
   * was not even named in the attacker's copy — a stack could be deleted from
   * under someone with no event, no actor and no sector. Same treatment the
   * mine-trigger path already got: the payload carries `attackerPlayerId` AND
   * a denormalized `attackerHandle`, because handles are renameable and
   * reusable (repos/identity.ts) so neither half stands alone.
   */
  "OrdnanceDestroyed",
  /**
   * PRIVATE to the captain who PLANTED a limpet that a shipyard sweep just
   * scrubbed. The sweeper's own `LimpetsSwept` summary names every planter it
   * uncovered; the planters themselves were told nothing, so a tracker simply
   * stopped reporting and the stakeout looked like a bug.
   */
  "LimpetSwept",
  /**
   * PRIVATE per-owner tick summary: deployables that expired or decayed to
   * nothing on the world tick (@bbs/jobs runOrdnanceDecay). The job deleted
   * rows silently, so a field a captain paid for and placed simply was not
   * there next time they looked. Batched — one row per owner per tick run,
   * never one per deleted stack.
   */
  "OrdnanceExpired",
  /** PRIVATE per-owner tick summary: attached limpets that timed out. */
  "LimpetExpired",
  /**
   * PRIVATE to a sensor-buoy owner (#414): a ship entered a sector their
   * buoys watch — who, in what hull. Rate-limited per (owner, sector,
   * entrant) by the `intel` config's alertCooldownMinutes. Never a planet.
   */
  "BuoyContact",
  /**
   * PRIVATE to the captain paying a port informant (#374): someone (or the
   * named mark) docked into the watched sector. Same spam gate as buoys —
   * one entry buzzes its watcher once, whichever source saw it.
   */
  "InformantTip",
  /**
   * PRIVATE to each stakeholder (#364): a pirate-side capture or a raze wiped
   * their silent-partner stake in a port — no refund. Names the port, the
   * captain who did it and what the stake had paid before it went.
   */
  "PortStakeWiped",
  /**
   * PRIVATE to the bondholder (#382): one or more bank bonds matured on the
   * tick — principal and pool-funded yield are back in the bank. Batched per
   * captain per tick.
   */
  "BondMatured",
  /**
   * PUBLIC (#392): the Dominion countdown — "Corp A leads Dominion by N" —
   * once a day in the final days of a season whose pinned rules count
   * Dominion. Totals only, never a sector (hidden planets score too). Corp
   * ids ride as `leaderCorpId`/`runnerUpCorpId`: a `corpId` key would
   * confine this galaxy-wide story to one corp's lane.
   */
  "DominionStandings",
] as const;

export type FeedEventType = (typeof FEED_EVENT_TYPES)[number];

/**
 * Away-recap curation — everything the feed shows PLUS the private
 * engine events worth telling a returning player about (raids on their
 * planets, damage taken, losses). utilities.awaySummary filters on this,
 * and live.events uses it as the non-corp-lane allowlist so the WS tail
 * never leaks raw engine noise (TradeExecuted, PlayerMoved, …) to the
 * client. Every type here needs a describeEvent case in the mobile app —
 * the guardrail test enforces it.
 */
export const RECAP_EVENT_TYPES = [
  ...FEED_EVENT_TYPES,
  // Private away-relevant engine events (not shown in the feed hydrate)
  "PlanetRaidReport",
  "PlanetLost",
  "HazardDamage",
  "OrdnanceTriggered",
  "ShipDestroyed",
  /** #601 — Federation escorted a Paragon out of Fed Space on turn renewal. */
  "TowedFromFederation",
] as const;

export type RecapEventType = (typeof RECAP_EVENT_TYPES)[number];

/**
 * Feed reactions (meta-social spec §4, "keep v1's five, per-player dedup").
 *
 * THE authority for the reaction vocabulary: the toggle mutation validates
 * against it and the mobile chip row mirrors the keys (the RN bundle can't
 * import this package at runtime — a mobile-side guardrail test asserts the
 * two lists stay identical).
 *
 * A player may hold SEVERAL of these on one event at once — v1's model
 * (`userReactions/{uid}.types` was an array) and what the client's
 * `myReactions.includes(key)` chip state has always assumed. "Dedup" is
 * per (event, player, TYPE): tapping 🔥 twice toggles it off, it never
 * double-counts, and 👍 does not evict 🔥.
 */
export const FEED_REACTION_TYPES = ["great", "not_great", "embarrassed", "upvote", "downvote"] as const;

export type FeedReactionType = (typeof FEED_REACTION_TYPES)[number];

export function isFeedReactionType(value: string): value is FeedReactionType {
  return (FEED_REACTION_TYPES as readonly string[]).includes(value);
}

/**
 * The live-tail signal for "this event's reaction counts changed".
 *
 * Deliberately NOT a FEED_EVENT_TYPE and NOT an outbox row: a reaction is not
 * a story, and outbox rows ARE feed rows (the same reasoning that keeps
 * presence deltas on their own channel). It rides the existing `bbs_events`
 * pg_notify channel as a synthetic envelope, is allowlisted in live.ts, and
 * the client patches the counts on the matching item instead of prepending a
 * new one. Nothing persists it, so nothing has to prune it.
 */
export const FEED_REACTION_LIVE_EVENT = "FeedReactionChanged";

/**
 * How many posts an operator may hold at the top of one galaxy's feed
 * (v1's pinnedMessagesV1 cap, kept). A pin board is a megaphone, not a
 * second feed — past three, nothing is pinned.
 */
export const MAX_PINNED_FEED_ITEMS = 3;

export type FeedSeverity = "minor" | "standard" | "major" | "critical";

/**
 * Feed severity — the left-border weight the client has always rendered
 * (`getSeverityStyle`) and the pg path hard-coded to "standard", so every
 * story from "someone joined" to "you were arrested" drew the same teal
 * hairline.
 *
 * Severity is a property of the STORY TYPE, not of the row, so it lives
 * here as one map instead of a column every write path would have to
 * remember to set. Anything unlisted is "standard".
 *
 * AMENDMENT (2026-08-06, approved): one type may read its own PAYLOAD when
 * the type genuinely carries two different stories. `CombatResolved` is the
 * case that forced it — the defender's copy ("you were attacked") and the
 * attacker's copy of a PvE kill they chose to start are the same type and
 * are not the same news. This stays a pure function of (type, payload) with
 * no row state and no write-path involvement, so the reason the rule existed
 * — no column, no scattering — still holds.
 */
const FEED_SEVERITY: Partial<Record<string, FeedSeverity>> = {
  // Something happened TO you, or the season itself moved.
  CombatResolved: "critical",
  FleetCombatResolved: "critical",
  ShipDestroyed: "critical",
  PlayerArrestedAtDock: "critical",
  /** #601 — private; Federation escorted you out of Fed on renewal. */
  TowedFromFederation: "major",
  ContrabandSeized: "critical",
  PlanetLost: "critical",
  SeasonEnded: "critical",
  // Consequential, but not a fire.
  AdminAnnouncement: "major",
  VersionUpdate: "major",
  SeasonAwardsGranted: "major",
  PortCaptured: "major",
  PortReverted: "major",
  PortDestroyed: "major",
  // Someone shot your deployed field off the map — an asset lost, the same
  // weight `OrdnanceTriggered` carries for the captain who flew into one.
  OrdnanceDestroyed: "major",
  // A stake you paid for is gone (#364).
  PortStakeWiped: "major",
  PlanetCaptured: "major",
  PlanetRaidReport: "major",
  TradingPostRobbed: "major",
  LimpetAttached: "major",
  InformantTip: "major",
  OrdnanceTriggered: "major",
  HazardDamage: "major",
  MercsDeserted: "major",
  CorpMemberDischarged: "major",
  CorpBannerDrift: "major",
  NamedNpcRobbed: "major",
  BeaconDestroyed: "major",
  // Ambient galaxy chatter.
  PlayerJoined: "minor",
  NamedNpcSighted: "minor",
  LandmarkDepleted: "minor",
};

/** THE event-type → severity lookup (client styling + any server preview). */
export function feedSeverityFor(eventType: string, payload?: unknown): FeedSeverity {
  const base = FEED_SEVERITY[eventType] ?? "standard";
  // No payload = asking about the TYPE, and the type-level answer stands.
  // `FEED_HIGHLIGHT_EVENT_TYPES` derives itself by asking exactly that
  // question, so refining without a row would silently drop CombatResolved
  // out of "Your Recent Highlights" — a guardrail test caught it.
  if (payload === undefined || payload === null) return base;
  const p = payload as Record<string, unknown>;

  // CombatResolved carries two very different stories on one type. The
  // defender's private copy — someone attacked YOU — is genuinely critical.
  // The attacker's copy of a PvE kill they chose to start is routine: five to
  // twelve a session, each drawing the same red border as losing your ship.
  // Being AMBUSHED writes NpcAmbush, which is in neither FEED_EVENT_TYPES nor
  // RECAP_EVENT_TYPES and is invisible — so the asymmetry ran backwards:
  // picking a fight and winning shouted, being jumped said nothing.
  if (eventType === "CombatResolved") {
    const defendersCopy = p.attackerPlayerId != null || p.attackerHandle != null;
    if (defendersCopy) return "critical";
    const lostTheShip = (p.destroyed as { attacker?: boolean } | undefined)?.attacker === true;
    if (lostTheShip) return "critical";
    // A PvE fight you started and survived is ambient chatter.
    if (p.kind === "pve" || (p.defenderHandle == null && p.defenderPlayerId == null)) return "minor";
    // PvP you initiated: consequential, but not the same as being hunted.
    return "major";
  }
  return base;
}

/**
 * "Your Recent Highlights" (gap #29) — the feed story types worth pulling
 * back OUT of the stream and showing a returning player first.
 *
 * v1 built this by searching the player's own feed for major/critical rows
 * in the last week; the severity table above is already that judgement, so
 * this is derived from it rather than being a second hand-kept list that
 * could drift. Highlights are PERSONAL (private rows only) — a galaxy-wide
 * story is not "your" highlight, it is just the feed.
 */
export const FEED_HIGHLIGHT_EVENT_TYPES: readonly string[] = FEED_EVENT_TYPES.filter(
  (t) => FEED_SEVERITY[t] === "major" || FEED_SEVERITY[t] === "critical"
);

/**
 * Comms hub (comms-hub proposal v0.3 §1). The player-facing channels, ONE
 * copy — `comms_reads.channel` is CHECKed against this list and the mobile
 * sub-tab row is built from it. `hails` is declared now so the watermark
 * table needs no migration when leg 5 lands.
 */
export const COMMS_CHANNELS = ["galaxy", "corp", "hails"] as const;
export type CommsChannel = (typeof COMMS_CHANNELS)[number];

/**
 * Feed delete → live removal (v0.3 §7 leg 2, closing v0.2 §3.5). Not a
 * story and not an outbox row: a synthetic envelope on the public lane
 * naming the deleted ids so connected clients drop them without a
 * re-hydrate. `refetch: true` replaces the id list when a bulk delete is too
 * large to enumerate over the wire.
 */
export const FEED_ITEM_DELETED_LIVE_EVENT = "FeedItemDeleted";
export const FEED_ITEM_DELETED_MAX_IDS = 200;

/**
 * Feed retention (meta-social spec §4: "30 days, critical/season/admin rows
 * exempt"). Exempt = every type the severity table calls critical, plus the
 * season ceremony and admin posts — the rows a captain scrolls back for.
 * Pinned rows are exempt by construction (the job joins feed_pins).
 */
export const FEED_RETENTION_DAYS = 30;
export const FEED_RETENTION_EXEMPT_TYPES: ReadonlySet<string> = new Set<string>([
  ...Object.entries(FEED_SEVERITY)
    .filter(([, severity]) => severity === "critical")
    .map(([type]) => type),
  "SeasonEnded",
  "SeasonAwardsGranted",
  "AdminAnnouncement",
  // The console's investment-outcome report (#333) counts port reverts from
  // these rows; kept for the season so the count isn't a 30-day window.
  "PortReverted",
]);

/**
 * Hidden planet locations (#338). A planet's sector is a SECRET its owner
 * keeps — "finding those remote dead-end locations and keeping them secret"
 * is the Trade Wars appeal three playtesters asked for unprompted. These are
 * the PUBLIC-lane story types that name a planet; their payloads must never
 * hand a stranger its sector.
 *
 * Two halves, one rule:
 *  - write path: public rows of these types are written WITHOUT a sector.
 *  - read path: every surface that serializes outbox rows to a client strips
 *    `sectorNumber` from these types for viewers who aren't entitled
 *    (game: repos/planetPrivacy.ts). That half is what silences the historic
 *    rows already sitting in the outbox.
 *
 * The planet NAME stays: names are not unique, no player-facing surface
 * resolves a name to a sector, and "X claimed Hollow Reach" is the story.
 */
export const PLANET_LOCATION_EVENT_TYPES: ReadonlySet<string> = new Set([
  "PlanetClaimed",
  "PlanetCaptured",
  // Public-lane row with no feed/recap listing today — redacted anyway so a
  // future allowlist change can't reopen the leak.
  "PlanetSiegeBreached",
]);

/** The location a planet story carries, or null when it carries none (or isn't one). */
export function planetLocationOf(eventType: string, payload: unknown): { planetId: string | null; sectorNumber: number } | null {
  if (!PLANET_LOCATION_EVENT_TYPES.has(eventType)) return null;
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  if (p.sectorNumber === undefined || p.sectorNumber === null) return null;
  const sectorNumber = Number(p.sectorNumber);
  if (!Number.isFinite(sectorNumber)) return null;
  return { planetId: typeof p.planetId === "string" ? p.planetId : null, sectorNumber };
}

/**
 * A copy of the payload with the location removed — the KEY is deleted, not
 * nulled: app builds before #338 render `sector ${p.sectorNumber ?? "?"}`,
 * and an absent key is what the current describer treats as "no sector".
 * Never mutates its input (live.ts hands one event object to every subscriber).
 */
export function withoutPlanetLocation<T>(payload: T): T {
  if (!payload || typeof payload !== "object") return payload;
  const rest = { ...(payload as Record<string, unknown>) };
  delete rest.sectorNumber;
  return rest as T;
}
