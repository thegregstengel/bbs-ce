/**
 * Screen-data adapters — each screen's composite load lands here. tRPC
 * answers are shaped onto the screen-data contracts the screens consume.
 * Screens import from HERE, never from a backend module.
 */
import { trpc } from "./backend";
import { authFacade } from "./auth";
import type { AvailableSeasonInfo } from "./seamTypes";

/** ports@v2 starport archetypes — each opens the full starport screen. */
// One copy: @bbs/domain owns the list (packages/domain/src/factions.ts).
// The local literal here was a mirror — a fourth starport archetype would
// have been added in one place and silently missed in the other.

/**
 * Human-readable line for a pg outbox event (display only — never matched).
 * The mapping itself lives in eventDescriptions.ts (a dependency-free leaf
 * so the guardrail test can run it under node); this re-export keeps
 * screenData THE import surface for screens — still exactly one copy.
 */
import { categoryFor, describeEvent, feedItemTypeFor, toFeedItem, toPostItem, type FeedEventRow, type GalaxyPostRow } from "./eventDescriptions";
import { STARPORT_ARCHETYPES } from "@bbs/domain";
import { starportFactionOf } from "./portDirectory";
import { applyServerUiLayout } from "./uiLayout";
export { categoryFor, describeEvent, feedItemTypeFor, toFeedItem, toPostItem };

/** Newest first by `timestamp`; a stable sort so equal stamps keep their arrival order. */
export function mergeByTime<T extends { timestamp?: unknown }>(items: T[]): T[] {
  const t = (x: T) => (typeof x.timestamp === "string" ? Date.parse(x.timestamp) || 0 : 0);
  return items.map((it, i) => [it, i] as const).sort((a, b) => t(b[0]) - t(a[0]) || a[1] - b[1]).map(([it]) => it);
}

export async function getFeedScreenData(params: { messageLimit?: number } = {}): Promise<any> {
  const [feed, me] = await Promise.all([
    trpc.screens.feed.query({ limit: params.messageLimit ?? 50 }),
    trpc.player.me.query(),
  ]);
  return {
    ok: true,
    data: {
      player: me.enrollment?.player ?? null,
      // ONE outbox-row → feed-item adapter (toFeedItem), shared with the
      // live WS tail so type/category/author match across hydrate and live.
      // ONE timeline (comms-hub v0.3 §1.1): stories and Galaxy posts merged
      // by time. FeedScreen floats pins to the top on its own.
      messages: mergeByTime([
        ...feed.events.map((e: FeedEventRow) => toFeedItem(e)),
        ...(((feed as { posts?: GalaxyPostRow[] }).posts ?? []).map((p) => toPostItem(p))),
      ]),
      // The composer's rules — enabled/level/length/canPost/blockedReason — are the server's answer.
      posting: (feed as { posting?: unknown }).posting ?? null,
      // "Your Recent Highlights" (gap #29): the server picks the player's own
      // major/critical stories from the last week (screens.feed.highlights) —
      // this was `[]`, so the section the FeedScreen has always rendered
      // could never appear. Same adapter as the stream, so the card is a
      // real FeedItem with real reaction chips.
      recommendations: ((feed as { highlights?: FeedEventRow[] }).highlights ?? []).map((e) => toFeedItem(e)),
    },
  };
}

export async function getLeaderboardScreenData(params: { limit?: number } = {}): Promise<any> {
  try {
    const [board, me, season] = await Promise.all([
      trpc.screens.leaderboard.query({ category: "overall", limit: params.limit ?? 20 }),
      trpc.player.me.query(),
      // Season context (gap #30) — was hardcoded null, so the board's season
      // strip never rendered and nobody could see the clock they are racing.
      // A missing season must not sink the whole board: the rankings are the
      // point, the header is the garnish.
      trpc.season.current.query().catch(() => null),
    ]);
    return {
      ok: true,
      data: {
        player: me.enrollment?.player ?? null,
        // `endDate` is the field name the card's countdown reads; dayNumber /
        // totalDays are server-computed (domain seasonProgress) so the client
        // never does season arithmetic of its own.
        season: season
          ? {
              id: season.seasonId,
              name: season.name,
              status: season.status,
              startDate: season.startAt,
              endDate: season.endAt,
              dayNumber: season.dayNumber,
              totalDays: season.totalDays,
              currentPlayers: season.currentPlayers,
              maxPlayers: season.maxPlayers,
            }
          : null,
        // #386: what the overall score is on this season ("seasonScore" on a
        // season with the one score; "xp" — or absent on older servers — else).
        overallScoreKind: board.scoreKind ?? "xp",
        leaderboard: {
          overall: board.players.map((p: { playerId: string; handle: string; score: number; secondaryScore?: number | null; level: number; rankTitle?: string; paragon?: number }, i: number) => ({
            // rank must ride the seed too — the card caches this seed for the
            // Overall tab, so the per-category path never gets to backfill it.
            rank: i + 1,
            playerId: p.playerId,
            displayName: p.handle,
            score: p.score,
            level: p.level,
            // W1b: track title + Legend (server-derived; absent on older servers).
            factionTitle: p.rankTitle,
            paragon: p.paragon ?? 0,
            // Credits companion score — the card renders "X XP | Y CR" for
            // overall only when this rides the seed (the cache means the full
            // fetch never gets to repair a dropped field).
            ...(p.secondaryScore !== null && p.secondaryScore !== undefined ? { secondaryScore: p.secondaryScore } : {}),
          })),
        },
      },
    };
  } catch (err: any) {
    if (String(err?.message ?? "").includes("join a season")) return { ok: false, code: "ERR_NO_SEASON" };
    throw err;
  }
}

/** Mobile tab ids → pg leaderboard categories (legacy names kept on the tabs). */
const PG_LEADERBOARD_CATEGORY: Record<string, string> = {
  overall: "overall",
  combat: "combat",
  missions: "missions",
  achiever: "achiever",
  corps: "corps",
  most_wanted: "mostWanted",
  bountyHunter: "bountyHunter",
  trade: "trade",
  explorer: "explorer",
  smuggler: "smuggler",
};

/** Per-category leaderboard through the seam (Most Wanted + Bounty Hunters cross here). */
export async function getSeasonLeaderboardAnywhere(params: { category: string; limit?: number }): Promise<any> {
  try {
    const category = PG_LEADERBOARD_CATEGORY[params.category] ?? "overall";
    const board = await trpc.screens.leaderboard.query({ category: category as never, limit: params.limit ?? 20 });
    const entries =
      params.category === "corps"
        ? (board.corps as Array<{ corpId: string; corpName: string; score: number; members: number }>).map((c, i) => ({
            rank: i + 1,
            corpId: c.corpId,
            corpName: c.corpName,
            displayName: c.corpName,
            score: c.score,
            memberCount: c.members,
            isCurrentPlayer: false,
          }))
        : (board.players as Array<{ playerId: string; handle: string; score: number; secondaryScore?: number | null; level: number; isMe: boolean; rankTitle?: string; paragon?: number }>).map(
            (p, i) => ({
              rank: i + 1,
              playerId: p.playerId,
              displayName: p.handle,
              score: p.score,
              ...(p.secondaryScore !== null && p.secondaryScore !== undefined ? { secondaryScore: p.secondaryScore } : {}),
              level: p.level,
              factionTitle: p.rankTitle,
              paragon: p.paragon ?? 0,
              isCurrentPlayer: p.isMe,
            })
          );
    return { ok: true, data: { category: params.category, entries } };
  } catch (err: any) {
    if (String(err?.message ?? "").includes("join a season")) return { ok: false, code: "ERR_NO_SEASON" };
    return { ok: false, code: "ERR_INTERNAL", message: String(err?.message ?? err) };
  }
}

/**
 * Dominion boards (#390/#391): solo or corp, season total or the recent
 * (30-day) window. One server call returns both scopes; `dominionCounts`
 * false = this season's board is a PREVIEW (no award yet).
 */
export async function getDominionBoardAnywhere(params: {
  window: "season" | "recent";
  scope: "solo" | "corps";
  limit?: number;
}): Promise<any> {
  try {
    const board = await trpc.screens.leaderboard.query({
      category: params.window === "recent" ? "dominionRecent" : "dominion",
      limit: params.limit ?? 20,
    });
    const entries =
      params.scope === "corps"
        ? board.corps.map((c, i) => ({
            rank: i + 1,
            corpId: c.corpId,
            corpName: c.corpName,
            displayName: c.corpName,
            score: c.score,
            ...(c.secondaryScore !== null && c.secondaryScore !== undefined ? { secondaryScore: c.secondaryScore } : {}),
            memberCount: c.members,
            isCurrentPlayer: false,
          }))
        : board.players.map((p, i) => ({
            rank: i + 1,
            playerId: p.playerId,
            displayName: p.handle,
            score: p.score,
            ...(p.secondaryScore !== null && p.secondaryScore !== undefined ? { secondaryScore: p.secondaryScore } : {}),
            level: p.level,
            factionTitle: p.rankTitle,
            paragon: p.paragon ?? 0,
            isCurrentPlayer: p.isMe,
          }));
    return { ok: true, data: { entries, dominionCounts: board.dominionCounts ?? false } };
  } catch (err: any) {
    if (String(err?.message ?? "").includes("join a season")) return { ok: false, code: "ERR_NO_SEASON" };
    return { ok: false, code: "ERR_INTERNAL", message: String(err?.message ?? err) };
  }
}

/** Public profile through the seam: pg maps utilities.publicProfile (prestige + roles) to the legacy shape. */
export async function getPlayerPublicProfileAnywhere(params: { playerId: string }): Promise<any> {
  try {
    const p: Record<string, any> = await trpc.utilities.publicProfile.query({ playerId: params.playerId });
    return {
      ok: true,
      data: {
        playerId: params.playerId,
        displayName: p.handle,
        level: p.level,
        // W1b identity (server-derived): track title, Legend, milestone badges.
        rankTitle: p.rankTitle ?? p.levelRank,
        paragon: p.paragon ?? 0,
        milestoneBadges: p.milestoneBadges ?? [],
        faction: p.side === "federation" ? "Federation" : p.side === "pirate" ? "Pirate" : "Neutral",
        corpName: p.corpName ?? undefined,
        kills: p.kills ?? 0,
        deaths: p.deaths ?? 0,
        // Engagement + career (gap #39): the profile card has always drawn
        // a Missions / Goals / Best Streak row and a Career (All-Time)
        // block; neither had a source, so the first read 0 · 0 · 0 and the
        // second never rendered. All server-computed — the seam only names.
        missionsCompleted: p.missionsCompleted ?? 0,
        goalsCompleted: p.goalsCompleted ?? 0,
        bestStreak: p.bestStreak ?? 0,
        seasonsPlayed: p.seasonsPlayed ?? 0,
        lifetimeStats: p.lifetimeStats ?? undefined,
        // pg prestige (server-computed, cosmetic) → the PrestigeResult shape the display renders.
        prestige: p.prestigeTier
          ? {
              tier: { key: String(p.prestigeTier.name).toLowerCase(), name: p.prestigeTier.name, icon: p.prestigeTier.icon, minTitles: 0 },
              nextTier: null,
              titleCount: (p.titles ?? []).length,
              titles: ((p.titles ?? []) as string[]).map((label, i) => ({
                id: `pg-title-${i}`,
                label,
                icon: "🏅",
                stat: "kills",
                threshold: 0,
                value: 0,
              })),
            }
          : undefined,
        // Season roles (meta-social §6) — display-only tiers.
        roles: p.roles ?? [],
        // Season insignia (earn-only flex) — THIS season's earnings; the
        // profile modal renders them as an Insignia row.
        insignia: p.insignia ?? [],
      },
    };
  } catch (err: any) {
    return { ok: false, message: String(err?.message ?? err) };
  }
}

/**
 * Current-season card data (Settings → Season Management). Answered from
 * player.me + season.list (seasonId == galaxyId), shaped to the
 * name/players/endDate/status fields the card renders.
 */
export async function getCurrentSeasonAnywhere(): Promise<{ currentSeason: any | null }> {
  try {
    const me = (await trpc.player.me.query()) as { enrollment: { player: { galaxyId: string } } | null };
    if (!me?.enrollment) return { currentSeason: null };
    const galaxyId = me.enrollment.player.galaxyId;
    const rows = (await trpc.season.list.query().catch(() => [])) as Array<Record<string, unknown>>;
    const season = rows.find((s) => s.id === galaxyId);
    return {
      currentSeason: {
        id: galaxyId,
        galaxyId,
        name: (season?.name as string) ?? "Galaxy",
        status: (season?.status as string) ?? "active",
        currentPlayers: (season?.currentPlayers as number) ?? 0,
        maxPlayers: (season?.maxPlayers as number) ?? 0,
        endDate: (season?.endAt as string | null) ?? null,
      },
    };
  } catch {
    return { currentSeason: null };
  }
}

/** Every joinable season, for the browser. */
export async function discoverAllSeasons(): Promise<Array<AvailableSeasonInfo & { reason?: string }>> {
  const rows = await trpc.season.list
    .query()
    .catch(() => [] as Array<{ id: string; name: string; status: string; currentPlayers: number; maxPlayers: number; sectorCount: number; pvpEnabled: boolean }>);
  return rows.map((s) => ({
    id: s.id,
    name: s.name,
    // NO blurb (the field is optional and deliberately absent): the server has
    // no per-season description to serve, and the card renders the real facts
    // (size, players, PvP) right below the name. This used to read
    // "Next-generation galaxy" — an internal codename on every season card AND
    // in the join confirm dialog.
    status: s.status as AvailableSeasonInfo["status"],
    reason: undefined,
    currentPlayers: s.currentPlayers,
    maxPlayers: s.maxPlayers,
    startDate: null,
    endDate: (s as { endAt?: string | null }).endAt ?? null,
    archetype: "standard",
    size: s.sectorCount,
    pvpEnabled: s.pvpEnabled,
    // Feature badges render VERBATIM on the join screen — never put an
    // internal name here (this used to render a badge reading "pg").
    features: [],
    canJoin: s.currentPlayers < s.maxPlayers,
    blocked: false,
  })) as Array<AvailableSeasonInfo & { reason?: string }>;
}

/** The bootstrap response contract every AuthContext call site reads. */
export interface BootstrapAnywhereResult {
  ok: boolean;
  t: string;
  data?: { playerId: string; galaxyId: string | null };
  code?: string;
  message?: string;
  warnings?: string[];
}

/**
 * First-login profile creation (ONE copy — every AuthContext bootstrap call
 * site routes here). Creates the users row via player.bootstrap (idempotent
 * server-side upsert).
 *
 * Email-verify note: player.bootstrap FORBIDs unverified password accounts,
 * but AuthContext's client-side needsEmailVerification gate keeps those
 * users on the verify screen before bootstrap is ever attempted — the same
 * UX v1 had. A server rejection still lands as ok:false, never a throw.
 */
export async function bootstrapAnywhere(gamerName: string): Promise<BootstrapAnywhereResult> {
  try {
    const result = await trpc.player.bootstrap.mutate({ displayName: gamerName });
    // 3.0 E7/E8: the panel layout rides the startup call — seed the one
    // in-memory layout so the first paint after sign-in needs no extra read.
    if (result.uiLayout !== undefined) applyServerUiLayout(result.uiLayout);
    return {
      ok: true,
      t: new Date().toISOString(),
      data: { playerId: result.user.id, galaxyId: null },
      warnings: result.warnings,
    };
  } catch (err: any) {
    // Same failure contract the legacy wrapper returns — call sites branch
    // on result.ok and log code/message instead of catching throws.
    return {
      ok: false,
      t: new Date().toISOString(),
      code: err?.data?.code ?? "ERR_UNKNOWN",
      message: err?.message ?? "Failed to initialize player profile",
    };
  }
}

/** joinSeason's un-bootstrapped rejection (player.ts) — matched by message
 *  because NOT_JOINABLE/SEASON_FULL share the PRECONDITION_FAILED code. */
const isUnbootstrappedError = (err: unknown): boolean =>
  (err as { data?: { code?: string } })?.data?.code === "PRECONDITION_FAILED" &&
  String((err as { message?: string })?.message ?? "").includes("Bootstrap your profile");

/** Join a season. */
export async function joinSeasonAnywhere(
  season: { id: string },
  /** The handle to fly under this season. */
  handle?: string
): Promise<void> {
  const join = () => trpc.player.joinSeason.mutate({ seasonId: season.id, ...(handle ? { handle } : {}) });
  try {
    await join();
  } catch (err) {
    // Un-bootstrapped edge: the users row is missing. player.bootstrap is
    // idempotent, so create the row and retry once; if bootstrap itself
    // rejects, THAT error surfaces to the caller's toast (SeasonBrowser)
    // rather than the opaque precondition.
    if (!isUnbootstrappedError(err)) throw err;
    const displayName = handle ?? authFacade.currentUser?.displayName ?? "Player";
    await trpc.player.bootstrap.mutate({ displayName });
    await join();
  }
}

// ---------------------------------------------------------------------------
// The mega-screens. Shapes mirror the scout-verified consumption contracts:
// critical-path fields exact, decorative fields default-safe.
// ---------------------------------------------------------------------------

type AnyRec = Record<string, any>;

/**
 * pg items.mine inventory keys → the legacy display names the screens read.
 * ONE copy — PlayerProfileContext and the ship screen both map through here.
 * Deployables (beacons/mines/limpets) are inventory items again: v1
 * buy-then-carry restored 2026-07-15 (bought at starport Supply, consumed
 * at deploy).
 */
export function toLegacyInventory(inv: Record<string, number>): AnyRec {
  return {
    fighters: inv.security_fighters ?? 0,
    workers: inv.mining_workers ?? 0,
    beacons: inv.nav_beacon ?? 0,
    mines: inv.proximity_mine ?? 0,
    limpets: inv.limpet_tracker ?? 0,
    goodsCloakingDevices: inv.goods_cloaking_device ?? 0,
    shipCloakingDevices: inv.ship_cloaking_device ?? 0,
    // The four passive ordnance stacks (v2.0.13): purchasable at Supply and
    // now deployable, so the bridge card needs their counts too.
    sentryDrones: inv.sentry_drone ?? 0,
    turrets: inv.turret ?? 0,
    sensorBuoys: inv.sensor_buoy ?? 0,
    cloakFields: inv.cloak_field ?? 0,
  };
}

/** player.me factionSide → the display label the legacy profile shape carries. */
const FACTION_SIDE_LABELS: Record<string, string> = { federation: "Federation", pirate: "Pirate", neutral: "Neutral" };

function legacyPlayerShape(me: AnyRec): AnyRec {
  const p = me?.enrollment?.player ?? {};
  return {
    /**
     * The pg PLAYER row id — the ONE identity every ownership comparison on
     * the wire speaks (planet ownerPlayerId, corp rosters, leaderboards).
     * Named `playerId` to match PlayerProfileContext exactly, so a screen can
     * compare against either profile shape and be right. Screens that reached
     * for a `.uid` here (there is none) silently compared undefined forever.
     */
    playerId: p.id ?? null,
    turnsRemaining: p.turns ?? 0,
    alignmentScore: p.alignment ?? 0,
    // Server-derived side (player.me factionSide = factionSideOf with the
    // galaxy's memberAlignment) — never a hardcoded ±threshold here.
    faction: FACTION_SIDE_LABELS[me?.enrollment?.factionSide as string] ?? "Neutral",
    // (#427) No season stats here: the old `stats`/`currentSeasonStats`
    // stand-ins existed only for the Getting Started card and were wrong
    // (`creditsEarned` was current credits, missions a hardcoded 0). That card
    // reads PlayerProfileContext — the one client copy of seasonStats.
    inventory: {},
    /** Escape-pod destination pending (hull spec §6) — raises the pod modal. */
    podChoice: p.podChoice ?? null,
    /** Ship cloak expiry (v2.0.7) — ISO while cloaked, null otherwise; the Ship Cloak card reads it. */
    cloakedUntil: p.cloakedUntil ?? null,
    /** Combat immunity expiry (#412) — ISO while immune, null otherwise. Blocks your own attacks. */
    pvpImmuneUntil: p.pvpImmuneUntil ?? null,
    ship: null as AnyRec | null,
  };
}

export async function getNavScreenData(params: AnyRec = {}): Promise<any> {
  try {
    const [me, view, presence] = await Promise.all([
      trpc.player.me.query(),
      trpc.nav.sector.query(),
      // Social presence (meta-social §2): connected captains only.
      trpc.live.presence.query().catch(() => ({ players: [] as AnyRec[] })),
    ]);
    if (!me.enrollment) return { ok: true, data: { notInGalaxy: true } };
    const sector = view.sector as AnyRec;
    const player = legacyPlayerShape(me);
    const ship = (me.enrollment as AnyRec).ship ?? {};
    player.ship = {
      name: ship.name ?? "Ship",
      classKey: ship.classKey,
      status: "ACTIVE", // disabled state removed (hull spec §4)
      starNav: { level: ship.tech?.starNav?.level ?? 0 },
      warpDrive: ship.tech?.warpDrive ?? { installed: false, level: 0 },
      tesseractDrive: ship.tech?.tesseract ?? { installed: false },
      galaxyId: me.enrollment.player.galaxyId,
    };
    return {
      ok: true,
      data: {
        notInGalaxy: false,
        player,
        ship: {
          fighters: ship.fighters ?? 0,
          shields: ship.shields ?? 0,
          torps: ship.torps ?? 0,
          hull: ship.hull ?? 0,
          maxHull: ship.maxStats?.hull ?? ship.hull ?? 0,
          maxShields: ship.maxStats?.shields ?? ship.shields ?? 0,
          techUpgrades: ship.tech?.modules ?? {},
        },
        sector: {
          sectorId: String(sector.number),
          // Player-bestowed name (season insignia), e.g. "Sector 1832 · Vega's Folly".
          sectorName: sector.playerName ?? null,
          // #407: the pilot's own landing — hidden from everyone else.
          landedOn: sector.viewerLandedOn ?? null,
          region: sector.region ?? "middle",
          territory: sector.territory,
          neighbors: (sector.neighbors ?? []).map((n: AnyRec) => String(n.number ?? n)),
          visitCount: 1,
          hazards: (sector.hazards ?? []).map((h: AnyRec) => h.hazardType ?? String(h)),
          pois: {
            ports: (sector.ports ?? []).map((p: AnyRec) => ({ id: p.id, name: p.name, type: p.archetype })),
            planets: (sector.planets ?? []).map((p: AnyRec) => ({ id: p.id, name: p.name, type: "planet" })),
            landmarks: (sector.landmarks ?? []).map((l: AnyRec) => ({ id: l.id, name: l.name, type: l.landmarkType })),
            stations: [],
            // Player-built shops. A post is NOT a port — no docking, no
            // services, no capture — so it rides its own list rather than
            // being folded into `ports`, which drives the docking affordance.
            tradingPosts: (sector.tradingPosts ?? []).map((t: AnyRec) => ({
              id: t.id,
              planetId: t.planetId,
              name: t.planetName,
              level: t.level,
              ownerHandle: t.ownerHandle ?? null,
              mine: t.mine ?? false,
              hasStock: t.hasStock ?? false,
            })),
            // All three ports@v2 starports open the starport screen (item 18:
            // the pirate haven hosts the Syndicate bounty registry).
            starports: (sector.ports ?? [])
              .filter((p: AnyRec) => STARPORT_ARCHETYPES.includes(p.archetype))
              .map((p: AnyRec) => ({ id: p.id, name: p.name })),
          },
          wormholes: (sector.wormholes ?? []).map((w: AnyRec) => ({
            id: w.id, name: w.name ?? "Wormhole", stability: w.stable ? "stable" : "unstable",
            // exitSector = the far end from here (sectorView wire name).
            bidirectional: w.bidirectional === true, destination: String(w.exitSector ?? ""),
          })),
          npcs: (sector.npcs ?? []).map((n: AnyRec) => ({
            id: n.id, type: n.npcType, name: n.name, tier: n.tier,
            // v2.0.3: server now sends classKey + rolled stats; ?? stays as the
            // old-payload fallback only.
            classKey: n.classKey ?? '',
            fighters: n.stats?.fighters ?? 0, shields: n.stats?.shields ?? 0, torpedoes: n.stats?.torps ?? 0,
          })),
          players: (sector.players ?? []).map((p: AnyRec) => ({
            // Insignia-decorated (epithet) — falls back to the bare handle.
            id: p.id, gamerName: p.decoratedHandle ?? p.handle, shipClass: "", alignment: "neutral", lastActive: null,
          })),
        },
        recentSectors: ((sector.recentVisits ?? []) as AnyRec[]).map((r) => ({
          sectorId: String(r.number),
          galaxyId: (sector.galaxyId as string) ?? "",
          lastVisited: r.lastVisitedAt,
          visitCount: r.visitCount ?? 1,
          sectorType: r.region ?? "",
          territory: r.territory ?? "",
        })),
        // The nav view sends visited flags per neighbor — the map renders
        // "been there" from this set (was hardcoded [] = everything unexplored).
        visitedNeighborIds: (sector.neighbors ?? [])
          .filter((n: AnyRec) => typeof n === "object" && n?.visited)
          .map((n: AnyRec) => String(n.number)),
        // Base list = the server's visible-ships view (nav.sector — same
        // filters as the scan counts: active ship, not landed, not
        // cloaked-to-you). Targeting semantics: offline captains stay listed.
        // Presence (spec §2) only marks who is connected — plus the
        // cloaked-but-connected captains it intentionally surfaces with the
        // ⬡ glyph, appended since they're absent from sector.players.
        playersInSector: (() => {
          const presencePlayers = (((presence as AnyRec).players ?? []) as AnyRec[]);
          const onlineIds = new Set(presencePlayers.map((p) => p.playerId));
          const sectorPlayers = ((sector.players ?? []) as AnyRec[]).map((p) => ({
            id: p.id,
            gamerName: p.decoratedHandle ?? p.handle,
            shipName: "",
            shipClass: "",
            alignment: "neutral",
            online: onlineIds.has(p.id),
          }));
          const sectorIds = new Set(sectorPlayers.map((p) => p.id));
          const presenceOnly = presencePlayers
            .filter((p) => !sectorIds.has(p.playerId))
            .map((p: AnyRec) => ({
              id: p.playerId,
              gamerName: p.cloaked ? `${p.decoratedHandle ?? p.handle} ⬡` : (p.decoratedHandle ?? p.handle),
              shipName: "",
              shipClass: "",
              alignment: "neutral",
              online: true,
            }));
          return [...sectorPlayers, ...presenceOnly];
        })(),
        pvpEnabled: (sector.pvpEnabled as boolean) ?? false,
      },
    };
  } catch (err: any) {
    return { ok: false, message: String(err?.message ?? err) };
  }
}

/** Sector territory enum → the faction buckets getFactionHaloColor switches on. */
function territoryToFaction(territory: string | null | undefined): string {
  return territory === "federation" || territory === "pirate" ? territory : "neutral";
}

/**
 * StarNav passive sweep through the seam (v2.0.5 — the scanner was never
 * ported: the legacy callable has no backend, so the card spun forever).
 * pg maps nav.scanner to the legacy ScannerData shape ScannerCard +
 * DenseSectorMapModal render: sectorIds are stringified sector numbers,
 * territory becomes the faction halo bucket, and NULL counts (below the
 * detail tier) stay ABSENT — unknown is never rendered as 0.
 */
export async function getScannerData(): Promise<any> {
  try {
    const sweep = await trpc.nav.scanner.query();
    const sectors = (sweep.sectors ?? []) as AnyRec[];
    const current = sectors.find((s) => s.distance === 0);
    const visibleSectors = sectors.map((s) => ({
      sectorId: String(s.number),
      sectorNumber: s.number,
      faction: territoryToFaction(s.territory),
      hopsFromPlayer: s.distance,
      detailTier: s.detail,
      // World-grid coordinates (v2.0.14): placeSectors() lays each contact on
      // its TRUE bearing when position + the current sector's position are
      // both present. Absent, it fell back to spreading the ring evenly —
      // which is why the sweep map never matched the galaxy's shape.
      ...(typeof s.gridX === "number" && typeof s.gridY === "number"
        ? { position: { x: s.gridX, y: s.gridY } }
        : {}),
      // Edge list for the dense-map modal — sectorId strings, already
      // server-restricted to the scanned set.
      connections: ((s.connections ?? []) as number[]).map((n) => String(n)),
      // empty tier = no entity intel at all → entities stays undefined;
      // poi tier omits the full-tier keys (players/npcs) instead of zeroing.
      ...(s.detail === "empty"
        ? {}
        : {
            entities: {
              ports: s.portCount ?? 0,
              planets: s.planetCount ?? 0,
              starports: 0, // pg portCount doesn't split capital archetypes out
              ...(s.playerCount !== null && s.playerCount !== undefined ? { players: s.playerCount } : {}),
              ...(s.npcCount !== null && s.npcCount !== undefined ? { npcs: s.npcCount } : {}),
              ...(s.hostileNpcCount !== null && s.hostileNpcCount !== undefined ? { hostileNpcs: s.hostileNpcCount } : {}),
            },
          }),
    }));
    return {
      ok: true,
      data: {
        currentSector: {
          id: current ? String(current.number) : "",
          faction: territoryToFaction(current?.territory),
          ...(typeof current?.gridX === "number" && typeof current?.gridY === "number"
            ? { position: { x: current.gridX, y: current.gridY } }
            : {}),
        },
        visibleSectors,
        // Ghost contacts (v2.0.14): the sweep's outer "?" ring — sectors one
        // hop past what it resolves, id + bearing only. Server-gated to the
        // top StarNav tiers; below them it comes back empty and the ring
        // simply doesn't render.
        detectedSectors: ((sweep as AnyRec).ghostContacts ?? []).map((g: AnyRec) => ({
          sectorId: String(g.number),
          direction: String(g.bearing),
        })),
        // The sweep's EFFECTIVE level (sensor_mastery +1 included) drives the
        // card title + legend — not the raw installed device level.
        starNavLevel: sweep.level,
        contactSummary: {
          totalSectors: sectors.length,
          hostileCount: sectors.filter((s) => s.distance > 0 && (s.hostileNpcCount ?? 0) > 0).length,
        },
        generatedAt: new Date().toISOString(),
      },
    };
  } catch (err: any) {
    return { ok: false, message: String(err?.message ?? err) };
  }
}

export async function getShipScreenData(params: AnyRec = {}): Promise<any> {
  try {
    const [me, screen, factions, events, inv] = await Promise.all([
      trpc.player.me.query(),
      trpc.screens.ship.query(),
      trpc.factions.me.query().catch(() => null),
      trpc.events.list.query().catch(() => ({ events: [] as AnyRec[] })),
      trpc.items.mine.query().catch(() => ({} as Record<string, number>)),
    ]);
    if (!me.enrollment) return { ok: true, data: { notInGalaxy: true } };
    const s = screen as AnyRec;
    const active = (s.ships ?? []).find((x: AnyRec) => x.active) ?? {};
    const max = active.maxStats ?? {
      holds: active.holds,
      shields: active.shields,
      fighters: active.fighters,
      torps: active.torps,
      hull: active.hull,
    };
    const player = legacyPlayerShape(me);
    // Real counts drive the bridge cards (deploy buttons + "aboard" chips).
    player.inventory = toLegacyInventory(inv as Record<string, number>);
    // Specialization card (v2.0.7): server-derived branch ranks + primary —
    // the card only formats (renderSpecializationCard reads roleProfile.ranks).
    player.roleProfile = s.roleProfile ?? null;
    // Legacy screens read `purchasePrice` per lot — the server's weighted-
    // average cost basis (avgCost) is that number now (0 = acquired free).
    const cargoLots = ((s.cargo ?? []) as AnyRec[]).map((l) => ({ ...l, purchasePrice: l.avgCost ?? 0 }));
    return {
      ok: true,
      data: {
        notInGalaxy: false,
        player,
        ship: {
          name: active.name ?? "Ship",
          // v2.0.3: real catalog name + tier from the wire (were classKey / hardcoded 1).
          className: active.className ?? active.classKey ?? "",
          tier: active.tier ?? 1,
          status: "ACTIVE", // disabled state removed (hull spec §4)
          special: active.specialAbility?.description ?? "",
          basePower: 50,
          escape: 0.3,
          stats: { fighters: active.fighters ?? 0, shields: active.shields ?? 0, torps: active.torps ?? 0, holds: active.holds ?? 0, hull: active.hull ?? 0 },
          baseStats: { fighters: max.fighters ?? 0, shields: max.shields ?? 0, torps: max.torps ?? 0, holds: max.holds ?? 0, hull: max.hull ?? 0 },
          upgrades: { fighters: 0, shields: 0, torps: 0, holds: 0, hull: 0 },
          techUpgrades: {},
          combatTiers: {},
          currentSectorId: String(s.sector?.number ?? 0),
          cargo: cargoLots,
          cargoCapacity: s.cargoCapacity ?? 0,
        },
        cargo: cargoLots,
        cargoUsed: s.cargoUsed ?? 0,
        cargoCapacity: s.cargoCapacity ?? 0,
        // Per-key hold volumes off the wire (contracts CargoVolumes) — the
        // planet storage / withdraw-Max math reads this, never a client table.
        cargoVolumes: (s.cargoVolumes ?? {}) as Record<string, number>,
        factionInfo: factions
          ? {
              faction: factions.side === "federation" ? "Federation" : factions.side === "pirate" ? "Pirate" : "Neutral",
              factionStatus: factions.tier,
              traderReputation: Math.min(100, Math.floor((factions.standings?.guild?.value ?? 0) / 10)),
              reputation: {
                federation: factions.standings?.federation?.value ?? 0,
                pirate: factions.standings?.pirate?.value ?? 0,
                neutral: 0,
              },
              // Factions module (spec §1/§3/§4): alignment + standing/rank
              // ledger, benefit curve, membership thresholds, §14 wanted flags.
              alignment: factions.alignment,
              standings: factions.standings,
              benefits: factions.benefits,
              thresholds: factions.thresholds,
              wantedBy: factions.wantedBy,
            }
          : null,
        missions: {
          active: (events.events ?? [])
            .filter((e: AnyRec) => e.status === "active" || e.claimable)
            .map((e: AnyRec) => ({
              id: e.id,
              title: e.title,
              description: e.description,
              status: e.claimable ? "completed" : "active",
              objectives: (e.objectives ?? []).map((o: AnyRec) => ({
                id: o.id,
                description: o.description,
                completed: (o.progress ?? 0) >= o.count,
                progress: { current: o.progress ?? 0, target: o.count },
              })),
              rewards: { credits: e.rewards?.credits ?? 0, xp: e.rewards?.xp ?? 0 },
            })),
        },
        // Wanted card (§14): live faction bounties on ME, in the legacy
        // shape renderWantedCard filters for.
        bounties: ((factions?.wantedBy ?? []) as AnyRec[]).map((w) => ({
          isOnMe: true,
          source: w.faction === "federation" ? "federation" : "pirate_syndicate",
          faction: w.faction,
          amount: w.amount,
        })),
        // #352: the server-computed wanted picture (heat, next √ step,
        // where to settle). Null/absent on servers that predate it.
        wantedStatus: factions?.wantedStatus ?? null,
        // Flight Log (gap #28): `screens.ship` already carries the viewer's
        // 8 most recent sector visits on its sector view — the seam threw
        // them away and shipped `[]`, so the ShipScreen's recentSectors
        // state has been empty since the port. Same mapping the nav path
        // uses, so both screens read one shape.
        recentSectors: ((s.sector?.recentVisits ?? []) as AnyRec[]).map((r) => ({
          sectorId: String(r.number),
          galaxyId: (s.sector?.galaxyId as string) ?? "",
          lastVisited: r.lastVisitedAt,
          visitCount: r.visitCount ?? 1,
          sectorType: r.region ?? "",
          territory: r.territory ?? "",
        })),
        // Special Items card (v2.0.7): the real event inventory from
        // screens.ship (was stubbed empty, so the card never rendered).
        // Registry metadata stays server-side (@bbs/domain EVENT_ITEM_REGISTRY)
        // — the seam only reshapes booster timestamps for the card's math.
        eventItems: ((s.eventInventory?.items ?? []) as AnyRec[]).map((i) => ({
          id: i.id,
          name: i.name,
          description: i.description,
          tier: i.tier, // 'consumable' | 'permanent' — the card's split
          rarity: i.rarity,
          activatable: i.activatable,
          quantity: i.quantity,
          equipped: i.equipped,
          statBonuses: i.statBonuses ?? null,
        })),
        cosmetics: (s.eventInventory?.cosmetics ?? []) as AnyRec[],
        // Wire boosters are { pct: FRACTION, expiresAt: ISO }; the card reads
        // { pct: whole %, expiresAt: epoch ms } (formatRemaining/`+{pct}%`).
        boosters: s.eventInventory?.boosters
          ? (Object.fromEntries(
              Object.entries(s.eventInventory.boosters as Record<string, AnyRec>).map(([stat, b]) => [
                stat,
                { pct: Math.round((b.pct ?? 0) * 100), expiresAt: b.expiresAt ? Date.parse(b.expiresAt) : null },
              ])
            ) as AnyRec)
          : null,
        // max from the wire (PERMANENT_EQUIP_SLOTS via screens.ship).
        equipSlots: s.eventInventory?.equipSlots ?? { used: 0, max: 3 },
      },
    };
  } catch (err: any) {
    return { ok: false, message: String(err?.message ?? err) };
  }
}

/** Season recap through the seam: pg maps season.summary to the legacy SeasonRecapData shape. */
export async function getSeasonRecapAnywhere(seasonId?: string): Promise<any> {
  if (!seasonId) return null;
  const s: AnyRec = await trpc.season.summary.query({ seasonId });
  const board = (s.topBoard ?? []) as AnyRec[];
  return {
    seasonId: s.seasonId,
    seasonName: s.name,
    status: "ended",
    summary: {
      leaderboard: board.map((row, i) => ({
        rank: i + 1,
        playerId: row.playerId,
        name: row.handle,
        credits: row.credits ?? 0,
        xp: row.xp ?? 0,
        kills: 0,
        deaths: 0,
        planetsOwned: 0,
        missionsCompleted: 0,
        sectorsVisited: 0,
      })),
      winners: Object.fromEntries(
        ((s.categoryWinners ?? []) as AnyRec[]).map((w) => [w.category, { playerId: w.playerId, name: w.handle, value: w.value }])
      ),
      totals: { players: s.playerCount ?? board.length },
      durationDays: 0,
      narrative: {
        headline: s.headline,
        subtitle: `${s.playerCount ?? board.length} captains flew this season.`,
        beats: ((s.categoryWinners ?? []) as AnyRec[]).map((w) => `${w.icon} ${w.label}: ${w.handle}`),
        ...(s.war?.winner ? { factionOutcome: `The ${s.war.winner} won the faction war.` } : {}),
      },
    },
    playerStats: null,
    playerRank: null,
    isWinner: false,
    isTopThree: false,
    playerAwards: [],
  };
}

/**
 * Record that this account has seen a season's recap (#45 — this was a
 * literal empty function through v2.0.13, so the full-screen ceremony could
 * re-pop on every cold start). The flag is per-season and server-side, so a
 * reinstall or a second device doesn't replay it. Never throws: failing to
 * remember a dismissal must not block the dismissal.
 */
export async function acknowledgeSeasonRecapAnywhere(seasonId?: string): Promise<void> {
  if (!seasonId) return;
  try {
    await trpc.season.acknowledgeRecap.mutate({ seasonId });
  } catch {
    // in-memory gate in GalaxyContext still suppresses it this session
  }
}

/** Legacy hold-tier display names (v1 HOLD_UPGRADE_TIERS) — decoration for the wire ladder; gains/costs come from the server. */
const HOLD_TIER_NAMES = ["Auxiliary Storage", "Reinforced Hold", "Expanded Cargo Deck", "Bulk Freight Module", "Maximum Capacity Overhaul"];

import { COMBAT_STAT_CONFIG } from "../src/constants/resourceTypes";

/** Card status for one ladder rung given the purchased tier. */
const tierStatusOf = (tier: number, purchased: number): "purchased" | "next" | "locked" =>
  tier <= purchased ? "purchased" : tier === purchased + 1 ? "next" : "locked";

export async function getStarportScreenData(params: { starportId: string }): Promise<any> {
  try {
    const [port, shipyard, me] = await Promise.all([
      trpc.screens.port.query(),
      // The catch is LOAD-BEARING: a failed shipyard fetch must not sink the
      // whole starport screen — but it silently removes the drive/upgrade
      // cards, so flag it and let the screen render the failure (v2.0.7).
      trpc.ship.shipyard.query().catch(() => ({ hulls: [] as AnyRec[], shipyardError: true })),
      trpc.player.me.query(),
    ]);
    const p = port as AnyRec;
    const capital = (p.ports ?? []).find((x: AnyRec) => STARPORT_ARCHETYPES.includes(x.archetype)) ?? (p.ports ?? [])[0];
    const shipStock: AnyRec = {};
    for (const hull of ((shipyard as AnyRec).hulls ?? []) as AnyRec[]) {
      if (hull.epic) continue; // epic hulls are never for sale — catalog-browser tease only

      shipStock[hull.classKey ?? hull.key] = {
        quantity: 99,
        price: hull.cost ?? hull.price ?? 0,
        baseStats: hull.baseStats ?? {},
        upgradeCaps: hull.upgradeCaps ?? {},
        escape: hull.escape ?? 0.3,
        tier: hull.tier ?? 1,
        role: hull.role ?? "",
        special: hull.specialAbility?.description ?? "",
        name: hull.name ?? hull.classKey,
        xpRequired: hull.xpRequired ?? 0,
        // Server-evaluated purchase gate (factions §6: XP + T3+ allegiance lock).
        canPurchase: hull.canPurchase !== false,
        denial: hull.denial ?? null,
        // W3 #379: what unlocks the tier ({ kind: level|legend, value, label }).
        // Null from servers that predate it.
        unlock: hull.unlock ?? null,
        faction: hull.faction ?? null,
        // #349/#350 hull-swap quotes ({ tradeIn, keep }) — server-computed net
        // price, trade-in credit, refit fee and what transfers. Null = older server.
        swap: hull.swap ?? null,
      };
    }
    const ship = ((me as AnyRec).enrollment as AnyRec)?.ship ?? {};
    // Drive catalog from the wire (v2.0.4, one-copy guardrail): the shipyard
    // query carries domain ShipCatalog.drives; every drive card derives from
    // it — no client-side cost mirrors. Null when the shipyard fetch failed.
    const drives = ((shipyard as AnyRec).drives as AnyRec) ?? null;
    // Upgrade ladders from the wire (v2.0.7): build the holdTiers/combatTiers
    // card shapes the screen renders (names are display decoration; gains,
    // costs, and tiers are the server's — costs carry the §4 discount).
    const upg = ((shipyard as AnyRec).upgrades as AnyRec) ?? null;
    const holdTiers = (upg?.holds?.tiers ?? []).map((t: AnyRec) => ({
      tier: t.tier,
      name: HOLD_TIER_NAMES[t.tier - 1] ?? `Hold Expansion ${t.tier}`,
      holdsGain: t.gain,
      cost: t.cost,
      status: tierStatusOf(t.tier, upg.holds.tier ?? 0),
    }));
    const combatTiers: AnyRec = {};
    for (const stat of ["shields", "fighters", "torps"] as const) {
      if (!upg?.[stat]) continue;
      combatTiers[stat] = {
        tiers: (upg[stat].tiers ?? []).map((t: AnyRec) => ({
          tier: t.tier,
          name: COMBAT_STAT_CONFIG[stat].upgradeTiers[t.tier - 1]?.name ?? `Tier ${t.tier}`,
          gain: t.gain,
          cost: t.cost,
          status: tierStatusOf(t.tier, upg[stat].tier ?? 0),
        })),
      };
    }
    const sn = ship.tech?.starNav ?? { installed: false, level: 0 };
    // Next drive steps priced by the SERVER (§4 service discount included —
    // exactly what installDrive charges). `drives` stays config for the
    // gates/labels; prices come only from drivePrices.
    const drivePrices = ((shipyard as AnyRec).drivePrices as AnyRec) ?? null;
    let starNavNextUpgrade: AnyRec | null = null;
    const snStep = drivePrices?.starnav;
    if (drives?.starnav && snStep) {
      starNavNextUpgrade = {
        label: sn.installed ? `Upgrade to Level ${snStep.level}` : 'Install StarNav 2002',
        level: snStep.level,
        price: snStep.cost,
        basePrice: snStep.cost,
        xpRequired: drives.starnav.xpGates?.[snStep.level - 1] ?? 0,
      };
    }
    return {
      ok: true,
      data: {
        starportInfo: {
          // One copy of the archetype→signage answer: portDirectory owns it
          // (over domain's capitalFactionOf), and the merged Station Directory
          // reads the same function. The inline ternary chain that used to sit
          // here was a second copy.
          faction: starportFactionOf(capital?.archetype),
          // The archetype itself, so the floor plan can stop INFERRING what a
          // dock offers. Without it the screen fell back to the Federation
          // list for anything that was not a pirate haven — which is why the
          // neutral Merchant Exchange wore Federation branding and drew a
          // bounty board it is not supposed to have.
          archetype: capital?.archetype ?? null,
          // CATALOG service keys for THIS port row (game_config.port_archetypes
          // → archetypes[].services, re-emitted by screens.port). The merged
          // Station Directory is built from these — the floor plan follows the
          // catalog instead of a hardcoded archetype→services memory of it.
          services: (capital?.services ?? []) as string[],
          // #581: docking refused, but this capital holds a live warrant on
          // you — the screen opens REGISTRY ONLY so the warrant can be
          // settled. Null on a normal dock (and from older servers).
          registryOnly: (capital?.registryOnly ?? null) as { faction: "federation" | "pirate"; reason: string } | null,
          name: capital?.name ?? "Starport",
          shipStock,
        },
        ship: {
          id: ship.id,
          name: ship.name ?? "Ship",
          status: "ACTIVE", // disabled state removed (hull spec §4)
          tier: ship.tier ?? 1, // v2.0.3: real catalog tier (warp-drive gate reads this)
          stats: { shields: ship.shields ?? 0, holds: ship.holds ?? 0, fighters: ship.fighters ?? 0, torps: ship.torps ?? 0, hull: ship.hull ?? 0 },
          // Effective ceilings (maxStatsFor — purchased tiers included): the
          // restock bays compute room as baseStats + upgrades − current.
          baseStats: {
            shields: ship.maxStats?.shields ?? ship.shields ?? 0,
            holds: ship.maxStats?.holds ?? ship.holds ?? 0,
            fighters: ship.maxStats?.fighters ?? ship.fighters ?? 0,
            torps: ship.maxStats?.torps ?? ship.torps ?? 0,
            hull: ship.maxStats?.hull ?? ship.hull ?? 0,
          },
          upgrades: { shields: 0, holds: 0, fighters: 0, torps: 0, hull: 0 },
          // Real ladders from the wire (v2.0.7) — were `{}`/`[]` stubs that
          // left all four capacity-upgrade cards dead.
          combatTiers,
          holdTiers,
          warpDrive: ship.tech?.warpDrive ?? { installed: false, level: 0 },
          tesseractDrive: ship.tech?.tesseract ?? { installed: false },
          starNav: sn,
          starNavNextUpgrade,
          drives,
          drivePrices,
          // #587 — remaining drive steps through max (cumulative, discounted).
          driveLadders: ((shipyard as AnyRec).driveLadders as AnyRec) ?? null,
          // Rename fee + restock unit prices from the wire (v2.0.7) — the
          // screen labels quote these, not constants. Null when the shipyard
          // fetch failed (screen falls back and flags the failure).
          renameCost: (shipyard as AnyRec).renameCost ?? null,
          restockPrices: (shipyard as AnyRec).restock ?? null,
          // Load-bearing shipyard failure flag: drive + upgrade cards are
          // missing when true; the screen renders an inline error with retry.
          shipyardError: !!(shipyard as AnyRec).shipyardError,
        },
        reputationPricing: { label: "Standard", percentage: 0 },
        reputationMultiplier: 1,
      },
    };
  } catch (err: any) {
    return { ok: false, message: String(err?.message ?? err) };
  }
}
