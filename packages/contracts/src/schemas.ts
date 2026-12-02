/**
 * @bbs/contracts/schemas — the BROWSER-SAFE half of the contracts package:
 * every zod schema, constant, and inferred type, with ZERO @trpc/server
 * dependency. The barrel (index.ts) re-exports all of this for the server,
 * and ALSO initializes tRPC at module scope — which THROWS in a browser
 * (the 2026-08-17 blank-console incident: Broadcast.tsx value-imported the
 * barrel). Client code that needs a runtime VALUE from contracts imports
 * from "@bbs/contracts/schemas"; type-only imports may use either path.
 */
import { z } from "zod";
import { uiLayoutSchema } from "./ui-layout.js";
import { CHART_DETAILS, CHART_LAYERS, CORP_ALIGNMENTS, CORP_LEDGER_ACTIONS, FAVORITE_TAG_MAX_LENGTH, LUXURY_ITEM_KEYS, HANDLE_SEARCH_MIN_LENGTH, TURN_REGEN_MODES, validateHandle } from "@bbs/domain";
// Feed/recap curation lists live in @bbs/domain (one copy); clients that
// need them (the mobile describeEvent guardrail test) import via contracts.
export {
  FEED_EVENT_TYPES,
  RECAP_EVENT_TYPES,
  FEED_REACTION_TYPES,
  FEED_REACTION_LIVE_EVENT,
  MAX_PINNED_FEED_ITEMS,
  COMMS_CHANNELS,
  FEED_ITEM_DELETED_LIVE_EVENT,
  feedSeverityFor,
  type CommsChannel,
  type FeedEventType,
  type RecapEventType,
  type FeedReactionType,
  type FeedSeverity,
} from "@bbs/domain";

export const pingInput = z.object({ echo: z.string().max(64).optional() });
export const pingOutput = z.object({
  ok: z.literal(true),
  uid: z.string(),
  echo: z.string().optional(),
  serverTime: z.string(),
});
export type PingInput = z.infer<typeof pingInput>;
export type PingOutput = z.infer<typeof pingOutput>;

// ---------------------------------------------------------------------------
// Player module (S1.3) — bootstrap / me / joinSeason.
// The handle rule itself lives in @bbs/domain (one copy); zod delegates.
// ---------------------------------------------------------------------------

const handleField = z.string().max(64).superRefine((s, ctx) => {
  const v = validateHandle(s);
  if (!v.ok) ctx.addIssue({ code: z.ZodIssueCode.custom, message: v.reason });
});

export const bootstrapInput = z.object({ displayName: handleField });
export type BootstrapInput = z.infer<typeof bootstrapInput>;

export const joinSeasonInput = z.object({
  seasonId: z.string().min(1).max(64),
  /** Per-galaxy handle; defaults to the account display name. */
  handle: handleField.optional(),
});
export type JoinSeasonInput = z.infer<typeof joinSeasonInput>;

/**
 * Pending escape-pod destination (hull spec §6): non-null ⇔ the player's ship
 * was destroyed and they must choose Sector 0 or their starbase — the
 * state-driven signal for the client's pod-choice modal.
 */
export const podChoiceState = z
  .object({ planetId: z.string(), planetName: z.string(), sectorNumber: z.number().int() })
  .nullable();
export type PodChoiceState = z.infer<typeof podChoiceState>;

/** Wire shape of a per-season player (dates as ISO strings). */
export const playerState = z.object({
  id: z.string(),
  galaxyId: z.string(),
  handle: z.string(),
  credits: z.number(),
  bankCredits: z.number(),
  xp: z.number(),
  level: z.number(),
  turns: z.number(),
  /** The tank cap — the BANK cap in accrue mode (#337). */
  maxTurns: z.number(),
  /** Next turn-cycle boundary (UTC grid, the season's cycleLengthHours). */
  nextTurnReset: z.string(),
  /**
   * Banked turns (#337): how the tank regenerates at `nextTurnReset` —
   * "reset" refills to `maxTurns`; "accrue" adds `turnsPerCycle`, capped.
   */
  turnRegenMode: z.enum(TURN_REGEN_MODES),
  /** Turns one boundary pays this captain ("reset": = maxTurns). */
  turnsPerCycle: z.number(),
  /** Turns the tank gains at `nextTurnReset` if nothing is spent first (0 = full). */
  nextTurnGrant: z.number(),
  sectorNumber: z.number(),
  alignment: z.number(),
  corpId: z.string().nullable(),
  podChoice: podChoiceState,
  /** Ship cloak expiry (items leg) — ISO instant while cloaked, null otherwise (v2.0.7: was server-only, so clients could never show cloak state). */
  cloakedUntil: z.string().nullable(),
  /**
   * Combat immunity expiry (#412) — ISO while immune (defense contract and/or
   * the post-loss window share the column), null otherwise. Immunity blocks
   * this player's own attacks and mines, so the client has to show it.
   */
  pvpImmuneUntil: z.string().nullable(),
  /**
   * Season-stat pick for profile cards. Every field here has a real write
   * site in the pg `players.stats` jsonb (repos/domain increment it) — keys
   * nothing writes (creditsEarned = a season-end projection of liquid
   * credits, timePlayedMinutes = untrackable) are deliberately NOT on the
   * wire. Names match utilities.publicProfile / ROLLUP_KEYS. Additive only.
   */
  seasonStats: z.object({
    sectorsExplored: z.number(),
    kills: z.number(),
    deaths: z.number(),
    missionsCompleted: z.number(),
    goalsCompleted: z.number(),
    bountiesCollected: z.number(),
    totalBountyCreditsEarned: z.number(),
    tradesCompleted: z.number(),
    planetsColonized: z.number(),
    distanceTraveled: z.number(),
    streakMilestonesHit: z.number(),
    /**
     * Sells that cleared their cost basis (#427) — the onboarding "sell for
     * a profit" step and the console's first-session funnel both read it.
     * Counted from the release that added it; older sells aren't in it.
     */
    profitableSells: z.number(),
    /**
     * #582 — the season's win record, split by opponent. `pvpWins` /
     * `pvpLosses` are decisive fights against another captain (an escape is
     * neither); `npcWins` is every fight won against an NPC (attack, ambush,
     * robbery that came to blows). Optional on the wire: additive, so a
     * reader must default a missing field to 0.
     */
    pvpWins: z.number().optional(),
    pvpLosses: z.number().optional(),
    npcWins: z.number().optional(),
  }),
});
export type PlayerState = z.infer<typeof playerState>;

export const shipState = z.object({
  id: z.string(),
  classKey: z.string(),
  /** Catalog display name of the hull class (server-resolved — clients never map classKey). */
  className: z.string(),
  /** Hull tier 1-7 from the catalog (v2.0.3: was never on the wire — clients hardcoded 1; T6/T7 = W3 #379). */
  tier: z.number(),
  name: z.string(),
  active: z.boolean(),
  holds: z.number(),
  shields: z.number(),
  fighters: z.number(),
  torps: z.number(),
  /** Current hull (hull spec §2) — 0 means destroyed; max rides in shipDetail.maxStats. */
  hull: z.number(),
});
export type ShipState = z.infer<typeof shipState>;

export const shipTech = z.object({
  holdTier: z.number().int(),
  shieldTier: z.number().int(),
  fighterTier: z.number().int(),
  torpTier: z.number().int(),
  /** Always 0 today — hull tiers are not sold (hull spec §2.1 door-open shape). */
  hullTier: z.number().int(),
  warpDrive: z.object({ installed: z.boolean(), level: z.number().int() }),
  tesseract: z.object({ installed: z.boolean() }),
  starNav: z.object({ installed: z.boolean(), level: z.number().int() }),
  /** Tech hub one-per-ship modules, keyed by catalog module key. */
  modules: z.record(z.string(), z.boolean()),
  /** #380 second module slot: the module this hull carries a second copy of (null = none). */
  extraModule: z.string().nullable().optional(),
});
export type ShipTechState = z.infer<typeof shipTech>;

const statBlock = z.object({
  holds: z.number(),
  shields: z.number(),
  fighters: z.number(),
  torps: z.number(),
  hull: z.number(),
});

/** Ship row + tech + SERVER-computed effective maxima (tech-module bonuses included). */
export const shipDetail = shipState.extend({
  tech: shipTech,
  maxStats: statBlock,
  /** Trade-in quote (catalog cost × resaleRate) — exactly what sellShip pays (v2.0.4: hangar Value). */
  tradeInValue: z.number(),
  /** Credits charged at purchase (starter/grant/pool hulls store 0); null on rows predating the column — clients render "Paid —". */
  purchasePrice: z.number().nullable(),
});
export type ShipDetail = z.infer<typeof shipDetail>;

export const userProfile = z.object({
  id: z.string(),
  displayName: z.string().nullable(),
  createdAt: z.string(),
  /**
   * When the rename cooldown lifts (gap #35), ISO, or null when a rename is
   * available now. Server-computed off `meta_social.rename.cooldownHours` so
   * Settings renders an honest disabled state without mirroring the knob.
   */
  renameAvailableAt: z.string().nullable().default(null),
});
export type UserProfile = z.infer<typeof userProfile>;

export const bootstrapOutput = z.object({
  created: z.boolean(),
  user: userProfile,
  warnings: z.array(z.string()),
  /**
   * 3.0 E7 (#513, additive): the account's normalized panel layout, carried
   * here so the client needs no extra round trip at startup. Optional so a
   * 2.x client — or a response from a revision that predates it — never
   * mis-reads; absent = defaults (`{ v: 1, tabs: {} }`).
   */
  uiLayout: uiLayoutSchema.optional(),
});
export type BootstrapOutput = z.infer<typeof bootstrapOutput>;

// ---------------------------------------------------------------------------
// Account module — self-service deletion (Play Store compliance; cutover
// Phase 6 prerequisite). Destructive op ⇒ name-typed confirmation (doctrine).
// ---------------------------------------------------------------------------

/** What a scrubbed account's display name becomes — the anonymized remainder. */
/**
 * Console roles, ranked LOW → HIGH. Mirrors the `admin_role` pg enum in
 * @bbs/db (the DB is the invariant; this is the ONE runtime copy the game
 * router and the console share). A row in `admin_users` = console access at
 * `viewer`; every mutation is gated at `moderator`, `admin` or `owner` — see
 * the tier table above `adminProcedure` in apps/game/src/routers/admin.ts.
 */
export const ADMIN_ROLES = ["viewer", "moderator", "admin", "owner"] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];

/** `role` meets or exceeds `min` on the ranked ladder. */
export function adminRoleAtLeast(role: AdminRole, min: AdminRole): boolean {
  return ADMIN_ROLES.indexOf(role) >= ADMIN_ROLES.indexOf(min);
}

export const DELETED_ACCOUNT_NAME = "Deleted Captain";
/** Typed-confirm fallback when the account has no display name (never bootstrapped, or already scrubbed). */
export const DELETE_CONFIRM_LITERAL = "DELETE";

export const deleteAccountInput = z.object({
  /**
   * Must equal the account's display name — or DELETE_CONFIRM_LITERAL when
   * the account has none (or was already scrubbed by an earlier attempt whose
   * Auth deletion failed, so retries don't demand the scrubbed placeholder).
   */
  confirmText: z.string().min(1).max(64),
});
export type DeleteAccountInput = z.infer<typeof deleteAccountInput>;

export const deleteAccountOutput = z.object({ deleted: z.literal(true) });
export type DeleteAccountOutput = z.infer<typeof deleteAccountOutput>;

// ---------------------------------------------------------------------------
// Console: the built-in accounts desk (`admin.accounts.*`, self-contained BBS
// plan §4.2). Only usable on a server running AUTH_MODE=local; on the hosted
// game every one of these answers PRECONDITION_FAILED.
//
// What the console may see of a built-in account is exactly
// `adminAccountSummary` — never a password hash, a token hash or a session id.
// ---------------------------------------------------------------------------

/**
 * May a console user with role `actor` act on the built-in account of someone
 * whose console role is `target` (`null` = not on the console roster)?
 *
 * Issuing a reset code is the power to take an account over, so it must never
 * reach UP the ladder: an admin may act on players, viewers and moderators,
 * but not on another admin or an owner. Only an owner may act on anyone —
 * an owner can already remove anyone from the roster (`admin.admins.revoke`).
 * The same rule covers disabling an account and revoking its sessions.
 */
export function adminMayManageAccount(actor: AdminRole, target: AdminRole | null): boolean {
  if (actor === "owner" || target === null) return true;
  return ADMIN_ROLES.indexOf(actor) > ADMIN_ROLES.indexOf(target);
}

export const adminAccountSummary = z.object({
  uid: z.string(),
  loginName: z.string(),
  /** The captain name (`users.display_name`) — null until the player has bootstrapped. */
  displayName: z.string().nullable(),
  /** The account holder's console role, if they are on the roster. */
  consoleRole: z.enum(ADMIN_ROLES).nullable(),
  createdAt: z.string(),
  passwordChangedAt: z.string(),
  /** Set = the account cannot sign in or refresh. */
  disabledAt: z.string().nullable(),
  /** Set only while the account is locked after wrong passwords (a time in the future). */
  lockedUntil: z.string().nullable(),
  /** Password checks since the last successful sign-in. */
  failedAttempts: z.number().int(),
  /** Sessions that can still refresh (not revoked, not expired). */
  activeSessions: z.number().int(),
  /** The latest sign-in or refresh on any session, or null if there is none on record. */
  lastUsedAt: z.string().nullable(),
  /** When the account's unused reset code runs out, if it has one that still works. */
  resetCodeExpiresAt: z.string().nullable(),
});
export type AdminAccountSummary = z.infer<typeof adminAccountSummary>;

/** Find accounts by the start of a login name, or one account by uid. Neither = the first page by login name. */
export const adminAccountsListInput = z
  .object({
    loginNamePrefix: z.string().max(64).optional(),
    uid: z.string().max(128).optional(),
    limit: z.number().int().min(1).max(100).default(50),
  })
  .optional();
export const adminAccountsListOutput = z.array(adminAccountSummary);

export const adminAccountTargetInput = z.object({ uid: z.string().min(1).max(128) });

export const adminIssueResetCodeOutput = z.object({
  uid: z.string(),
  loginName: z.string(),
  /** The code, in clear — returned this ONE time and stored nowhere. */
  code: z.string(),
  expiresAt: z.string(),
});
export type AdminIssueResetCodeOutput = z.infer<typeof adminIssueResetCodeOutput>;

export const adminSetAccountDisabledInput = z.object({ uid: z.string().min(1).max(128), disabled: z.boolean() });
export const adminSetAccountDisabledOutput = z.object({
  uid: z.string(),
  disabledAt: z.string().nullable(),
  /** Sessions ended by this call (always 0 when enabling). */
  sessionsRevoked: z.number().int(),
});

export const adminRevokeAccountSessionsOutput = z.object({ uid: z.string(), sessionsRevoked: z.number().int() });

/**
 * Platform safety rails, published to the client (gap inventory #16/#17).
 * Rides `player.me` rather than a dedicated procedure: `me` is the ONE call
 * every client already makes at startup (AuthContext) and re-makes on every
 * profile refresh, so the gate and the maintenance notice arrive with zero
 * added round trips and re-arrive within a poll of an operator flipping them.
 *
 * FAIL-SAFE CONTRACT: `minVersion` is a threshold, not a verdict — the client
 * compares its own version and decides. A server that omits this block, or a
 * client too old to read it, gates NOBODY. The shipped default is `0.0.0`.
 */
export const platformStatus = z.object({
  /** True only while an operator has deliberately raised the wall. */
  maintenance: z.boolean(),
  /** The operator's sentence. Render verbatim when `maintenance` is true. */
  maintenanceMessage: z.string(),
  /** Semver floor. `0.0.0` = inert; nothing in the field is below it. */
  minVersion: z.string(),
  /** Android versionCode floor. `0` = inert. Undefined on web clients. */
  minVersionCode: z.number(),
  /** Optional extra line for the update screen ("" = show nothing). */
  updateMessage: z.string(),
  /**
   * Is the outbound push pipeline ARMED on this deployment (gap #42/#43)?
   *
   * The client asks for the OS notification permission and registers a push
   * token only when this is true. While push ships inert, no player is
   * prompted for a permission that would do nothing; when an operator arms it,
   * the token base fills in naturally as players open the app.
   *
   * Optional so a client running against a revision that predates it — or a
   * cached `me` — reads "not armed" rather than crashing on a missing key.
   */
  pushEnabled: z.boolean().optional(),
});
export type PlatformStatus = z.infer<typeof platformStatus>;

/**
 * Captain identity (W1b #346/#347/#348) — rank title on the alignment track,
 * milestone badges, Legend past the cap. Server-DERIVED (domain ranks.ts),
 * strictly cosmetic. ADDITIVE on every surface that carries it: older
 * clients never read it, and nothing they read changed shape.
 */
export const rankTrack = z.enum(["lawful", "neutral", "outlaw"]);
export const identityBadge = z.object({ key: z.string(), label: z.string(), icon: z.string(), level: z.number().int() });
export const milestoneReward = z.object({
  level: z.number().int(),
  kind: z.enum(["unlock", "title", "badge"]),
  key: z.string(),
  label: z.string(),
});
export const captainIdentity = z.object({
  rankTitle: z.string(),
  rankTrack,
  /** Legend rank past the cap. Display name is "Legend"; `paragon` is the internal identifier only so the +900 alignment tier keeps "Paragon". */
  paragon: z.object({ rank: z.number().int(), xpIntoRank: z.number(), xpStep: z.number() }),
  badges: z.array(identityBadge),
  /** Self only: the rewards waiting at the next milestone level (null past the ladder). */
  nextMilestone: z.object({ level: z.number().int(), rewards: z.array(milestoneReward) }).nullable().optional(),
});
export type CaptainIdentityWire = z.infer<typeof captainIdentity>;

export const meOutput = z.object({
  /** Null until bootstrap has created the account profile. */
  user: userProfile.nullable(),
  /** Null until the user has joined a season. */
  enrollment: z
    .object({
      player: playerState,
      ship: shipDetail.nullable(),
      /**
       * The player's faction side — domain factionSideOf(alignment, the
       * galaxy's factions.memberAlignment). Clients read this; they never
       * re-derive it from a hardcoded ±threshold.
       */
      factionSide: z.enum(["federation", "pirate", "neutral"]),
      /** W1b — rank title / badges / Legend (optional: additive). */
      identity: captainIdentity.optional(),
    })
    .nullable(),
  /**
   * Optional so an older client — or a `me` response served by a revision
   * that predates this — is never mis-read. Absent = nothing to enforce.
   */
  platform: platformStatus.optional(),
});
export type MeOutput = z.infer<typeof meOutput>;

export const joinSeasonOutput = z.object({
  player: playerState,
  ship: shipState,
});
export type JoinSeasonOutput = z.infer<typeof joinSeasonOutput>;

/** Account display-name update (Settings → Edit Profile crosses the seam). */
export const updateProfileInput = z.object({ displayName: handleField });
export type UpdateProfileInput = z.infer<typeof updateProfileInput>;
/**
 * `handle` is the VISIBLE captain name after the rename (gap #35) — null when
 * the caller has no live enrollment, in which case only the account label
 * moved and the next season join inherits it.
 */
export const updateProfileOutput = z.object({ user: userProfile, handle: z.string().nullable() });
export type UpdateProfileOutput = z.infer<typeof updateProfileOutput>;

/**
 * Notification pref categories — THE one copy (utilities router + mobile
 * Settings). Opt-out semantics: a key missing from the stored jsonb means
 * enabled. `pushEnabled` is the master switch; the v1-parity client keys
 * (seasonCountdown/combat/missions) sit alongside the design-review
 * category set (economy/season/corp/social) for the S2 push sender.
 */
export const NOTIFICATION_PREF_CATEGORIES = [
  "pushEnabled",
  "seasonCountdown",
  "combat",
  "missions",
  "economy",
  "season",
  "corp",
  "social",
] as const;
export const notificationPrefCategory = z.enum(NOTIFICATION_PREF_CATEGORIES);
export type NotificationPrefCategory = z.infer<typeof notificationPrefCategory>;
/** Partial updates merge over stored prefs; the full record comes back. */
export const setNotificationPrefsInput = z.record(notificationPrefCategory, z.boolean());
export const notificationPrefsOutput = z.record(notificationPrefCategory, z.boolean());

/**
 * Push token registration (gap #42/#43). The token is opaque and long; the
 * platform tag decides the FCM message shape, so the client sends it rather
 * than the server guessing from a user agent.
 */
export const registerPushInput = z.object({
  token: z.string().min(10).max(4096),
  platform: z.enum(["android", "web", "ios"]).optional(),
  appVersion: z.string().max(32).optional(),
});
export const unregisterPushInput = z.object({ token: z.string().min(10).max(4096) });

/**
 * Quiet hours — the non-boolean half of a player's push preferences, so it
 * cannot live in the flat `notification_prefs` record.
 *
 * `utcOffsetMinutes` is what the CLIENT reports (`-getTimezoneOffset()`), not
 * an IANA zone: the server decides quiet hours in the dispatcher's hot loop
 * with no tz database, and an offset is the whole answer there.
 */
export const pushQuietHours = z.object({
  enabled: z.boolean(),
  startHour: z.number().int().min(0).max(23),
  endHour: z.number().int().min(0).max(23),
  utcOffsetMinutes: z.number().int().min(-14 * 60).max(14 * 60),
});
export const pushSettingsOutput = z.object({ quietHours: pushQuietHours });
export const setPushSettingsInput = z.object({ quietHours: pushQuietHours });
export type PushSettingsOutput = z.infer<typeof pushSettingsOutput>;

/**
 * Admin broadcasts — the in-app interrupt channel. THE one copy of the
 * shape: `admin.broadcast.send` writes it, `player.broadcasts` reads it,
 * and the mobile NotificationContext renders it. A toast slides in and is
 * gone; a modal blocks until the captain taps OK. Nothing but a deliberate
 * admin broadcast may raise one — gameplay events belong in the feed.
 */
export const BROADCAST_STYLES = ["toast", "modal"] as const;
export const BROADCAST_PRIORITIES = ["info", "warning", "critical"] as const;
export const broadcastStyle = z.enum(BROADCAST_STYLES);
export const broadcastPriority = z.enum(BROADCAST_PRIORITIES);
export type BroadcastStyle = z.infer<typeof broadcastStyle>;
export type BroadcastPriority = z.infer<typeof broadcastPriority>;

/**
 * THE season XP dial (galaxies.config.xpMultiplier, #334) — the only
 * sanctioned mid-season pacing knob (2026-08-15 ruling). One copy of the
 * bounds so the console disables exactly what admin.galaxies.setXpMultiplier
 * refuses: 0.25–4.0 in steps of 0.01.
 */
export const XP_MULTIPLIER_MIN = 0.25;
export const XP_MULTIPLIER_MAX = 4;
export const xpMultiplierValue = z
  .number()
  .finite()
  .min(XP_MULTIPLIER_MIN)
  .max(XP_MULTIPLIER_MAX)
  .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, { message: "xpMultiplier allows at most two decimals" });

/** Bounds are shared so the console disables the button on exactly what the server refuses. */
export const BROADCAST_TITLE_MAX = 120;
export const BROADCAST_MESSAGE_MAX = 1000;
export const BROADCAST_URL_LABEL_MAX = 40;
/** Nothing may sit in front of every player for longer than a month. */
export const BROADCAST_MAX_LIFETIME_DAYS = 30;
/** The version quick send's "Update Now" sentinel — defined in @bbs/domain
 * (mobile's runtime-safe value source), re-exported for the console. */
export { BROADCAST_UPDATE_URL } from "@bbs/domain";

export const broadcastComposeFields = z.object({
  title: z.string().trim().min(1).max(BROADCAST_TITLE_MAX),
  message: z.string().trim().min(1).max(BROADCAST_MESSAGE_MAX),
  style: broadcastStyle,
  priority: broadcastPriority,
  /** ISO instant; absent = live until revoked. */
  expiresAt: z.string().datetime().optional(),
  url: z.string().url().max(500).optional(),
  urlLabel: z.string().trim().min(1).max(BROADCAST_URL_LABEL_MAX).optional(),
});

/** Omit the galaxy to hit EVERY active galaxy (the admin fan-out convention). */
export const sendBroadcastInput = broadcastComposeFields.extend({ galaxyId: z.string().optional() });
export const sendBroadcastOutput = z.object({ sent: z.number().int(), galaxyIds: z.array(z.string()) });

/**
 * What the client renders. `source` is always "admin" today — it rides on
 * the wire because the mobile modal has always labelled the source, and a
 * second source would be a server change, not a client one.
 */
export const playerBroadcast = z.object({
  id: z.string(),
  galaxyId: z.string(),
  title: z.string(),
  message: z.string(),
  style: broadcastStyle,
  priority: broadcastPriority,
  source: z.literal("admin"),
  url: z.string().nullable(),
  urlLabel: z.string().nullable(),
  expiresAt: z.string().nullable(),
  createdAt: z.string(),
  createdBy: z.string(),
});
export type PlayerBroadcast = z.infer<typeof playerBroadcast>;
export const playerBroadcastsOutput = z.array(playerBroadcast);
export const dismissBroadcastInput = z.object({ broadcastId: z.string().uuid() });
export const dismissBroadcastOutput = z.object({ dismissed: z.literal(true) });

/**
 * Handle SUBSTRING search within the caller's galaxy (corp invites, bounty
 * targets). The floor is @bbs/domain's HANDLE_SEARCH_MIN_LENGTH — one copy —
 * because a 1-char substring returns the whole roster, which is not a search.
 */
export const playerSearchInput = z.object({ query: z.string().min(HANDLE_SEARCH_MIN_LENGTH).max(20) });

export const playerSearchOutput = z.array(
  z.object({ id: z.string(), handle: z.string(), level: z.number() })
);

// ---------------------------------------------------------------------------
// Nav module (S1.3) — move / sector view / scan / wormhole.
// ---------------------------------------------------------------------------

const sectorNumber = z.number().int().min(0);

/** v1 anti-stale-client guard: the move names BOTH endpoints. */
export const moveInput = z.object({
  fromSector: sectorNumber,
  toSector: sectorNumber,
  /** Smuggling spec §4: pay customs off automatically if scanned while carrying. */
  autoBribe: z.boolean().optional(),
});
export type MoveInput = z.infer<typeof moveInput>;

export const scanInput = z.object({ radius: z.number().int().min(1).max(3) });
export type ScanInput = z.infer<typeof scanInput>;

export const wormholeInput = z.object({ wormholeId: z.string().uuid() });
export type WormholeInput = z.infer<typeof wormholeInput>;

/** The consolidated per-sector view (v1 getScreenData shape, PG edition). */
/**
 * Buying off a player-built post's shelves (the shop half of gap: posts were
 * visible to nobody and tradeable by nobody). Priced by the domain against
 * the commodity anchor with a floor tied to the co-located port — the client
 * never sends a price.
 */
export const tradingPostBuyInput = z.object({
  // .uuid() like every other planet input — a bare string reached Postgres and
  // raised `invalid input syntax for type uuid`, which escaped as a raw 500.
  planetId: z.string().uuid(),
  commodity: z.string().min(1).max(32),
  units: z.number().int().positive().max(10_000),
});
export const tradingPostBuyOutput = z.object({
  player: playerState,
  unitPrice: z.number(),
  units: z.number(),
  total: z.number(),
  remainingStock: z.number(),
  planetName: z.string(),
});
export type TradingPostBuyInput = z.infer<typeof tradingPostBuyInput>;

/** What a visitor sees on a post's shelves, with the price they would pay. */
export const tradingPostShelfOutput = z.object({
  postId: z.string(),
  planetId: z.string(),
  planetName: z.string(),
  level: z.number(),
  ownerHandle: z.string().nullable(),
  mine: z.boolean(),
  items: z.array(
    z.object({
      commodity: z.string(),
      units: z.number(),
      unitPrice: z.number(),
      /** What a port in THIS sector charges, for an at-a-glance comparison. */
      localPortPrice: z.number().nullable(),
      /**
       * Holds one unit occupies (equipment is 2). Server-supplied so the shop
       * can size a "Max" against real cargo room instead of mirroring the
       * market catalog in the client.
       */
      volumePerUnit: z.number(),
    })
  ),
});

export const sectorView = z.object({
  number: sectorNumber,
  /**
   * The VIEWER's own landing (#407): landed ships are hidden from everyone
   * else, so without this the pilot had no sign they were still parked.
   * Moving, warping, or any hostile act launches.
   */
  viewerLandedOn: z.object({ planetId: z.string(), planetName: z.string() }).nullable(),
  region: z.string(),
  territory: z.string(),
  safeZone: z.boolean(),
  /** Player-bestowed name (season insignia cartographers_mark), e.g. "Sector 1832 · Vega's Folly". */
  playerName: z.string().nullable(),
  ports: z.array(z.object({ id: z.string(), name: z.string(), archetype: z.string(), destroyed: z.boolean() })),
  planets: z.array(
    z.object({ id: z.string(), name: z.string(), planetType: z.string(), ownerPlayerId: z.string().nullable() })
  ),
  /**
   * Player-built trading posts standing on planets in this sector.
   *
   * A post is a REAL destination — it holds stock, accrues a till and can be
   * robbed — but it was absent from every sector payload, so nothing could
   * render it: not the sector tab, not StarNav, not the scanner. The owner
   * saw it only on their own planet detail, and a passing captain had no way
   * to know it existed at all.
   *
   * Deliberately NOT folded into `ports`: a post is not a port (no services,
   * no docking, no capture) and clients branch on that array to draw the
   * docking affordance.
   */
  tradingPosts: z.array(
    z.object({
      id: z.string(),
      planetId: z.string(),
      planetName: z.string(),
      level: z.number(),
      /** Null when the planet is unowned/abandoned — the post still stands. */
      ownerHandle: z.string().nullable(),
      /** True when the viewer owns it: the client shows manage, not visit. */
      mine: z.boolean(),
      /** Whether anything is on the shelves right now (drives "open"/"bare"). */
      hasStock: z.boolean(),
    })
  ),
  stations: z.array(z.object({ id: z.string(), stationType: z.string(), level: z.number() })),
  landmarks: z.array(z.object({ id: z.string(), name: z.string(), landmarkType: z.string() })),
  /** exitSector = the far end from THIS sector; bidirectional = false for a one-way hole (only listed from its entry side). */
  wormholes: z.array(z.object({ id: z.string(), name: z.string().nullable(), exitSector: sectorNumber, stable: z.boolean(), bidirectional: z.boolean() })),
  hazards: z.array(z.object({ hazardType: z.string() })),
  neighbors: z.array(z.object({ number: sectorNumber, visited: z.boolean() })),
  /** Other live players here (self excluded), insignia-decorated (season flex). */
  players: z.array(
    z.object({
      id: z.string(),
      handle: z.string(),
      /** Season epithet insignia label — null for the unadorned. */
      epithet: z.string().nullable(),
      /** decorateHandle(handle, insignia) — "«handle», «epithet»". */
      decoratedHandle: z.string(),
    })
  ),
  npcs: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      npcType: z.string(),
      tier: z.number(),
      /** Template hull class (npc_tables tier template) — the engage modal's class line. */
      classKey: z.string(),
      /** Rolled combat stats from the npc row (v2.0.3: were missing → clients showed F:0 S:0 T:0). */
      stats: z.object({ fighters: z.number(), shields: z.number(), torps: z.number() }),
    })
  ),
  /** The viewer's 8 most recent visits (v1 Recent Sectors list). */
  recentVisits: z.array(
    z.object({
      number: sectorNumber,
      lastVisitedAt: z.string(),
      visitCount: z.number(),
      region: z.string(),
      territory: z.string(),
    })
  ),
  /** Galaxy PvP flag — the territory badge is territory + this. */
  pvpEnabled: z.boolean(),
});
export type SectorView = z.infer<typeof sectorView>;


/**
 * Entry-trigger report (conflict spec §4 + hull spec §3.3) — null when
 * nothing fired. Sector fighters and their auto-engage damage are gone
 * (2026-07-14 ruling): mines are the only entry hazard ordnance now.
 */
export const encounterReport = z
  .object({
    minesTriggered: z.number(),
    mineDamage: z.number(),
    /** Hull lost to shield overflow (hull spec §3.1). */
    hullDamage: z.number(),
    /** Hull hit 0 — the ship is gone; the pod flow ran (playerState.podChoice may be set). */
    shipDestroyed: z.boolean(),
    /**
     * #370 new-player survival floor: the hit would have destroyed this
     * low-tier hull, so it was left at 1 hull instead (once — a ship already
     * at 1 hull has no floor). Optional: additive for pre-#370 clients.
     */
    survivalFloor: z.boolean().optional(),
  })
  .nullable();


/**
 * Hazard damage report (v1 hazardEffects) — null when the journey touched no
 * hazards. Arrival rolls full chance; warp pass-through sectors roll at the
 * reduced transit chance and appear here only when they HIT. `effect` is
 * "shield_damage"/"explosion" when it bit, "avoided" when an arrival-sector
 * chance roll missed, or an informational tag (ion storm / nebula) with
 * zero damage.
 */
export const hazardDamageReport = z
  .object({
    effects: z.array(
      z.object({ sectorNumber: z.number().int(), hazardType: z.string(), effect: z.string(), damage: z.number() })
    ),
    totalDamage: z.number(),
    /** Hull lost to shield overflow (hull spec §3.3). */
    hullDamage: z.number(),
    /** Hull hit 0 — the ship is gone; the pod flow ran. */
    shipDestroyed: z.boolean(),
  })
  .nullable();
export type HazardDamageReport = z.infer<typeof hazardDamageReport>;

/** Pre-fight ship stats / per-side losses (resolver StatBlock on the wire). */
export const combatStatBlock = z.object({
  fighters: z.number(),
  shields: z.number(),
  torpedoes: z.number(),
  hull: z.number(),
});
export type CombatStatBlock = z.infer<typeof combatStatBlock>;

/** NPC encounter report (conflict spec §6) — null when space stayed quiet. */
export const npcEncounterReport = z
  .object({
    npcId: z.string(),
    npcName: z.string(),
    npcType: z.string(),
    tier: z.number(),
    aggressive: z.boolean(),
    ambush: z
      .object({
        winner: z.enum(["npc", "player", "none"]),
        damageTaken: z.object({ fighters: z.number(), shields: z.number(), torps: z.number(), hull: z.number() }),
        /** Hull hit 0 — the ship is gone; the pod flow ran. */
        shipDestroyed: z.boolean(),
        lootCredits: z.number(),
        xpGained: z.number(),
        /**
         * Resolver pre-fight snapshot + odds, PLAYER's perspective (the NPC is
         * the resolver attacker, so winProbability = 1 − its odds). The recap
         * renders these instead of fabricating stats. null = no ship.
         */
        recap: z
          .object({
            winProbability: z.number(),
            you: z.object({ ship: combatStatBlock, power: z.number() }),
            npc: z.object({ ship: combatStatBlock, attrition: combatStatBlock, power: z.number() }),
          })
          .nullable(),
      })
      .nullable(),
    pendingExpiresAt: z.string().nullable(),
    /** Customs scan outcome on PATROL contact (smuggling spec §4) — null when no scan ran. */
    customs: z
      .object({
        scanned: z.boolean(),
        caught: z.boolean(),
        bribed: z.boolean(),
        seizedUnits: z.number(),
        fine: z.number(),
        bribe: z.number(),
        deviceConsumed: z.boolean(),
      })
      .nullable()
      .optional(),
  })
  .nullable();

export const moveOutput = z.object({
  player: playerState,
  sector: sectorView,
  exploration: z.object({ firstVisit: z.boolean(), xpAwarded: z.number() }),
  hazardDamage: hazardDamageReport,
  encounter: encounterReport,
  npcEncounter: npcEncounterReport,
});
export type MoveOutput = z.infer<typeof moveOutput>;

export const sectorOutput = z.object({ player: playerState, sector: sectorView });
export type SectorOutput = z.infer<typeof sectorOutput>;

/** One deployable stack in a swept sector: kind + quantity, OWNERSHIP HIDDEN. */
export const scanDeployableRow = z.object({ kind: z.string(), quantity: z.number() });

export const scanOutput = z.object({
  player: playerState,
  radius: z.number(),
  /**
   * Sensor gate (Group A redesign): deployables detection needs StarNav ≥
   * the configured detection level. Below it, `deployables` is null on every
   * sector and `hint` nudges toward better sensors.
   */
  sensors: z.object({
    level: z.number(),
    detectionLevel: z.number(),
    deployablesVisible: z.boolean(),
    hint: z.string().nullable(),
  }),
  sectors: z.array(
    z.object({
      number: sectorNumber,
      distance: z.number(),
      region: z.string(),
      /** Player-bestowed sector name — named sectors show up on scans. */
      playerName: z.string().nullable(),
      portCount: z.number(),
      planetCount: z.number(),
      landmarkCount: z.number(),
      playerCount: z.number(),
      npcCount: z.number(),
      hazardTypes: z.array(z.string()),
      /** Kind + quantity per stack; [] = swept clean, null = sensors too weak. */
      deployables: z.array(scanDeployableRow).nullable(),
    })
  ),
});
export type ScanOutput = z.infer<typeof scanOutput>;

export const wormholeOutput = z.object({
  player: playerState,
  sector: sectorView,
  scattered: z.boolean(),
  /**
   * §16 ruling: SCATTERED (unstable) exits are forced-jump arrivals and roll
   * the full-chance hazard arrival roll; stable transits stay exempt (null).
   */
  hazardDamage: hazardDamageReport,
});
export type WormholeOutput = z.infer<typeof wormholeOutput>;

// ---------------------------------------------------------------------------
// Trade module (S1.3, market spec v1.0) — buy / sell / port info.
// ---------------------------------------------------------------------------

export const tradeExecuteInput = z.object({
  portId: z.string().uuid(),
  commodity: z.string().min(1).max(32),
  units: z.number().int().positive(),
});
export type TradeExecuteInput = z.infer<typeof tradeExecuteInput>;

export const tradeTotals = z.object({
  unitPrice: z.number(),
  subtotal: z.number(),
  tax: z.number(),
  fee: z.number(),
  total: z.number(),
});

export const cargoState = z.array(
  z.object({
    commodity: z.string(),
    units: z.number(),
    contraband: z.boolean(),
    /**
     * Weighted-average acquisition cost per unit (credits) — buys blend the
     * true cost (subtotal+tax+fee) in; free acquisitions (loot, planet
     * withdrawals) stay at 0. Clients render real pre-trade profit from it.
     */
    avgCost: z.number(),
  })
);
export type CargoState = z.infer<typeof cargoState>;

export const tradeOutput = z.object({
  player: playerState,
  cargo: cargoState,
  totals: tradeTotals,
  stock: z.object({ commodity: z.string(), stock: z.number(), maxStock: z.number() }),
  /** Sell legs only: avgCost × units sold — the true acquisition cost of the sold units. */
  costBasis: z.number().optional(),
  /** Sell legs only: totals.total − costBasis (negative = sold at a loss). */
  profit: z.number().optional(),
  /** Sell legs only: extra credits an active Credit Booster paid on a positive profit (0 otherwise). */
  boostBonus: z.number().optional(),
});
export type TradeOutput = z.infer<typeof tradeOutput>;

/**
 * Per-key hold volume map — THE wire copy of domain `commodityVolumes(market,
 * contraband)`: every market commodity at its catalog volumePerUnit plus every
 * contraband key at its mapped commodity's volume. Clients size Max buttons
 * and storage math off this map and never carry their own copy; unknown keys
 * read as 1, the same fallback the server's used-holds math applies.
 */
export const cargoVolumes = z.record(z.string(), z.number());
export type CargoVolumes = z.infer<typeof cargoVolumes>;

/** Live quote sheet for a port (spec §4 effective prices at current state). */
export const portInfoOutput = z.object({
  port: z.object({
    id: z.string(),
    name: z.string(),
    archetype: z.string(),
    sectorNumber: z.number(),
    taxRate: z.number(),
    /** Flat port fee (catalog tuning portFeePct) — with taxRate, clients quote real estimated totals. */
    feePct: z.number(),
    services: z.array(z.string()),
  }),
  commodities: z.array(
    z.object({
      commodity: z.string(),
      /**
       * Per-commodity port mode (market spec strict specialization): false =
       * the port NEVER sells this to players (specialist buy-only side) but
       * still buys it at its anchor. Clients must not render a Buy control
       * when false — trade.buy rejects it (NOT_SOLD_HERE).
       */
      sells: z.boolean(),
      stock: z.number(),
      maxStock: z.number(),
      /** What the player pays per unit at current stock+pressure (meaningless when sells=false). */
      buyPrice: z.number(),
      /** What the port PAYS per unit — quoted for every commodity, including sells:false rows. */
      sellPrice: z.number(),
    })
  ),
  /** Region's contraband sale-detection floor (smuggling spec §4) — the client's pre-sale warning. */
  saleScanRisk: z.object({ scanPercent: z.number() }).optional(),
  /**
   * Contraband sale quote at THIS sector (smuggling spec §3) — the same math
   * smuggling.sell settles with. atFence: a fence operates in the sector, so
   * sales are flat & safe (scanPercent 0) and the Black Market screen owns
   * them; otherwise rows carry the regional premium and scanPercent is the
   * sale-time detection the seller accepts. Present once the smuggling
   * module is seeded.
   */
  contraband: z
    .object({
      atFence: z.boolean(),
      scanPercent: z.number(),
      rows: z.array(
        z.object({
          key: z.string(),
          name: z.string(),
          unitPrice: z.number(),
          /** Fence shelf price per unit here; null when no fence operates in the sector. */
          buyUnitPrice: z.number().nullable(),
          maxUnitsPerTxn: z.number(),
        })
      ),
    })
    .optional(),
  /**
   * Per-player price modifiers already applied to the quoted prices
   * (factions spec §4): alignment band at faction ports + guild band
   * everywhere. Percentages are what the client banner renders
   * (negative = discount on buys).
   */
  pricing: z
    .object({
      /** Faction whose alignment band priced this port ("neutral" = none). */
      portFaction: z.enum(["federation", "pirate", "neutral"]),
      /** Alignment component on buys, as a rounded percent (−20..+50). */
      alignmentPct: z.number(),
      /** Guild-standing component on buys, as a rounded percent (−10..0). */
      guildPct: z.number(),
      /** Combined buy-side percent the quotes already include. */
      combinedPct: z.number(),
      /** Sell-side percent (hostile penalty only; 0 otherwise). */
      sellPct: z.number(),
    })
    .optional(),
});
export type PortInfoOutput = z.infer<typeof portInfoOutput>;

export const portInfoInput = z.object({ portId: z.string().uuid() });
export type PortInfoInput = z.infer<typeof portInfoInput>;

/**
 * Exact lot quote (#490): a whole trade prices at the lot-average stock, so a
 * large lot's unit price differs from the per-unit quote sheet. This is the
 * same domain call the trade transaction charges by — what the confirm step
 * shows is what trade.buy / trade.sell charges at the current market state.
 */
export const tradeQuoteInput = tradeExecuteInput.extend({ side: z.enum(["buy", "sell"]) });
export type TradeQuoteInput = z.infer<typeof tradeQuoteInput>;
export const tradeQuoteOutput = tradeTotals.extend({
  /** Port stock after the trade (sells clamp at maxStock). */
  stockAfter: z.number(),
});
export type TradeQuoteOutput = z.infer<typeof tradeQuoteOutput>;

// ---------------------------------------------------------------------------
// Corp module (S1.3, C3) — form / join / manage / bank.
// ---------------------------------------------------------------------------

const corpPoliciesShape = z.object({
  storage: z.object({ view: z.boolean(), deposit: z.boolean(), withdraw: z.boolean() }),
  defenses: z.object({ view: z.boolean(), place: z.boolean(), clear: z.boolean() }),
  planet: z.object({ build: z.boolean() }),
  bank: z.object({ spend: z.boolean() }),
});

/**
 * Corp banner alignment — the ONE vocabulary, re-exported from @bbs/domain
 * (`corp-alignment.ts`). It moved a layer down at the corp alignment
 * mechanics spec so @bbs/db's CHECK constraint and the domain predicates can
 * derive from the same array; this export keeps the historical import path.
 * Gameplay effects are LIVE behind the `corp_alignment.enabled` flag.
 */
export { CORP_ALIGNMENTS };
export const corpAlignment = z.enum(CORP_ALIGNMENTS);
export type CorpAlignmentValue = z.infer<typeof corpAlignment>;

export const corpCreateInput = z.object({
  name: z.string().max(64),
  alignment: corpAlignment.optional(),
  joinPolicy: z.enum(["open", "request", "invite"]).optional(),
});
export const corpIdInput = z.object({ corpId: z.string().uuid() });
export const corpTargetInput = z.object({ targetPlayerId: z.string().uuid() });
export const corpDecisionInput = corpTargetInput.extend({ decision: z.enum(["approve", "reject"]) });
export const corpRoleInput = corpTargetInput.extend({
  action: z.enum(["promote", "demote", "transferLeadership"]),
});
export const corpSettingsInput = z.object({
  joinPolicy: z.enum(["open", "request", "invite"]).optional(),
  policies: corpPoliciesShape.deepPartial().optional(),
});
export const corpBankInput = z.object({
  action: z.enum(["deposit", "withdraw"]),
  amount: z.number().int().positive(),
});

/**
 * Corp alignment spec §4.1 — the leader-set banner flip. `confirmName` is
 * the house destructive-op rule (name-typed confirm), validated server-side
 * against the corp's own name.
 */
export const corpSetAlignmentInput = z.object({
  alignment: corpAlignment,
  confirmName: z.string().min(1),
});

export const corpSummary = z.object({
  id: z.string(),
  name: z.string(),
  /** Banner alignment (corp alignment spec — gameplay-live behind the flag). */
  alignment: corpAlignment,
  joinPolicy: z.string(),
  memberCap: z.number(),
  bankCredits: z.number(),
  /** Corp MOTD (meta-social spec §1) — null when unset. */
  notice: z.string().nullable().optional(),
  /** ISO timestamp of the last banner flip; null = never flipped (§9 grandfather). */
  alignmentChangedAt: z.string().nullable().optional(),
});

/** Corp alignment spec §12 — what the client needs to render the banner surfaces. */
export const corpBannerStatus = z.object({
  /** Master switch: false ⇒ the banner is cosmetic and every control below is hidden. */
  enabled: z.boolean(),
  /** The hostility ceiling in force (±this alignment). */
  joinTolerance: z.number(),
  /** My standing against MY corp's banner. */
  inTolerance: z.boolean(),
  outOfBannerSince: z.string().nullable(),
  /** When grace expires — discharge, or (for the leader) the banner flips independent. */
  dischargeAt: z.string().nullable(),
  /** Crew currently out of tolerance (officers/leader see the roster count). */
  outOfToleranceCount: z.number(),
  /** §4 flip economics, for the leader's Change Banner control. */
  flip: z.object({
    fee: z.number(),
    /** §9 grandfather: the corp's first flip is free and cooldown-exempt. */
    free: z.boolean(),
    cooldownUntil: z.string().nullable(),
    /** Held-port archetypes that block a flip to each committed banner. */
    conflicts: z.object({ federation: z.array(z.string()), pirate: z.array(z.string()) }),
  }),
});
export type CorpBannerStatus = z.infer<typeof corpBannerStatus>;

export const corpViewOutput = z
  .object({
    corp: corpSummary,
    myRole: z.enum(["leader", "officer", "member"]),
    members: z.array(
      z.object({
        playerId: z.string(),
        handle: z.string(),
        role: z.string(),
        joinedAt: z.string(),
        /** §3.3 drift stamp — non-null means this member's grace clock is running. */
        outOfBannerSince: z.string().nullable().optional(),
      })
    ),
    pendingRequests: z.array(z.object({ playerId: z.string(), handle: z.string() })),
    policies: corpPoliciesShape,
    bannerStatus: corpBannerStatus,
  })
  .nullable();
export type CorpViewOutput = z.infer<typeof corpViewOutput>;

export const corpJoinOutput = z.object({ joined: z.boolean(), requested: z.boolean(), corp: corpSummary });
/**
 * corps.invite — `joined: true` when the target had already ASKED to join:
 * the invite is then an approval and joins them outright (#1076), so the
 * officer's screen says "they're in", not "invitation sent".
 */
export const corpInviteOutput = z.object({ sent: z.boolean(), joined: z.boolean() });
export const corpRequestState = z.enum(["pending", "rejected"]).nullable();
export type CorpRequestState = z.infer<typeof corpRequestState>;
export const corpListOutput = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    /** Banner alignment (corp alignment spec — gameplay-live behind the flag). */
    alignment: corpAlignment,
    joinPolicy: z.string(),
    memberCap: z.number(),
    memberCount: z.number(),
    /** Browse-table enrichment (v2.0.7): treasury + leader handle. */
    bankCredits: z.number(),
    leaderName: z.string(),
    /**
     * The CALLER's own join request at this corp — the state of their most
     * recent one: `pending` (filed, undecided), `rejected` (an officer
     * declined it; a new request may be filed), or null (none, or the last
     * one was approved). Server truth for the browse list's "Pending" /
     * "Declined" labels — the client used to keep this on the device, so a
     * rejection left "Pending" on the screen forever.
     */
    myRequest: corpRequestState,
  })
);
export const corpInvitesOutput = z.array(
  z.object({ inviteId: z.string(), corpId: z.string(), corpName: z.string(), invitedAt: z.string() })
);
export const corpBankOutput = z.object({ corp: corpSummary, player: playerState });

/**
 * Corp ledger (gap #27) — the member-visible activity feed. The action
 * vocabulary is CORP_LEDGER_ACTIONS in @bbs/domain: one copy, mirrored by
 * the DB CHECK and asserted equal by an invariant test.
 */
export const corpLedgerAction = z.enum(CORP_LEDGER_ACTIONS);
export type CorpLedgerActionSchema = z.infer<typeof corpLedgerAction>;

export const corpLedgerInput = z.object({
  corpId: z.string().uuid(),
  limit: z.number().int().positive().max(100).optional(),
  /** Keyset cursor: the id of the last row of the previous page (newest-first). */
  cursor: z.number().int().positive().optional(),
});

export const corpLedgerEntry = z.object({
  id: z.number(),
  action: z.string(),
  /** NULL actor = a system write (the held-port upkeep tick). */
  actorPlayerId: z.string().nullable(),
  actorHandle: z.string().nullable(),
  /** Signed, corp-relative: positive into the treasury, negative out of it. NULL = no credits moved. */
  amount: z.number().nullable(),
  targetPlayerId: z.string().nullable(),
  targetHandle: z.string().nullable(),
  detail: z.record(z.string(), z.unknown()),
  at: z.string(),
});

export const corpLedgerOutput = z.object({
  entries: z.array(corpLedgerEntry),
  nextCursor: z.number().nullable(),
});
export type CorpLedgerOutput = z.infer<typeof corpLedgerOutput>;

/**
 * Foreign-corp profile (gap #26) — the PUBLIC face of a corporation. No
 * treasury, no policies, no notice, no ledger, no pending requests: see
 * getCorpProfile's header for why each is absent.
 */
export const corpProfileOutput = z.object({
  id: z.string(),
  name: z.string(),
  alignment: corpAlignment,
  joinPolicy: z.string(),
  memberCap: z.number(),
  memberCount: z.number(),
  hasOpenings: z.boolean(),
  foundedAt: z.string(),
  leader: z.object({ playerId: z.string(), handle: z.string() }).nullable(),
  members: z.array(
    z.object({ playerId: z.string(), handle: z.string(), role: z.string(), joinedAt: z.string() })
  ),
  viewerIsMember: z.boolean(),
});
export type CorpProfileOutput = z.infer<typeof corpProfileOutput>;


// ---------------------------------------------------------------------------
// Ordnance module (S1.3, conflict spec §4) — deploy / attack / list.
// ---------------------------------------------------------------------------

export const ordnanceDeployInput = z.object({
  kind: z.string().min(1).max(32),
  quantity: z.number().int().positive().max(1000),
});
// Deploys consume inventory (v1 buy-then-carry restored 2026-07-15) — no
// credit charge; `remaining` reports what's left aboard after the deploy.
export const ordnanceDeployOutput = z.object({ player: playerState, deployed: z.number(), remaining: z.number() });
export const ordnanceAttackOutput = z.object({
  player: playerState,
  won: z.boolean(),
  destroyedUnits: z.number(),
  winChance: z.number(),
  /** Hull spec §3.3: a defeat's spill can destroy the ship (pod flow ran). */
  shipDestroyed: z.boolean(),
  /**
   * What the attempt cost the ship (zero on a win). The client used to be
   * told only won/destroyedUnits and had to invent the damage report.
   */
  losses: z.object({ fighters: z.number(), shields: z.number(), hullDamage: z.number() }),
});
/**
 * Pre-attack readout: what is in the sector, what the duel weighs, and the
 * un-swung odds — so the confirm dialog quotes the server's numbers instead
 * of a client guess. Read-only; costs nothing.
 */
export const ordnanceAttackPreviewOutput = z.object({
  /** Hostile (non-own, non-corp) stacks in the current sector. */
  stacks: z.array(z.object({ kind: z.string(), name: z.string(), quantity: z.number() })),
  hostileUnits: z.number(),
  playerPower: z.number(),
  ordnancePower: z.number(),
  /** Un-swung, clamped win chance; the roll adds ±`swing`. */
  winChance: z.number(),
  swing: z.number(),
  turnCost: z.number(),
  canAttack: z.boolean(),
  /** Null when canAttack; otherwise the ONE thing in the way. */
  blockedReason: z.string().nullable(),
});
/**
 * Deploy room at the captain's CURRENT sector, per catalog kind — the exact
 * numbers deploy is checked against (sector total incl. the owned-planet
 * bonus, galaxy-wide player total). The deploy card reads `remaining` off
 * this instead of mirroring a cap.
 */
export const ordnanceHeadroomOutput = z.object({
  sectorNumber: z.number(),
  ownsPlanetInSector: z.boolean(),
  kinds: z.array(
    z.object({
      kind: z.string(),
      name: z.string(),
      sectorCap: z.number(),
      playerCap: z.number(),
      sectorDeployed: z.number(),
      playerDeployed: z.number(),
      remaining: z.number(),
    })
  ),
});
/** #371 — recover your own mines here back into inventory (default: the whole stack). */
export const ordnanceRecoverMinesInput = z.object({ quantity: z.number().int().positive().max(1000).optional() }).optional();
export const ordnanceRecoverMinesOutput = z.object({
  player: playerState,
  recovered: z.number(),
  /** Proximity mines now aboard (inventory). */
  aboard: z.number(),
  leftInField: z.number(),
});
/** #371 — Patrol-line T3+ sweep hostile mines, torpedoes per mine (default: as many as possible). */
export const ordnanceSweepMinesInput = z.object({ quantity: z.number().int().positive().max(1000).optional() }).optional();
export const ordnanceSweepMinesOutput = z.object({
  player: playerState,
  swept: z.number(),
  torpsSpent: z.number(),
  minesRemaining: z.number(),
});
/** #371 — what the mine verbs would do at the current sector. Read-only; the client never decides eligibility. */
export const ordnanceMineActionsOutput = z.object({
  sectorNumber: z.number(),
  ownMines: z.number(),
  canRecover: z.boolean(),
  recoverTurnCost: z.number(),
  hostileMines: z.number(),
  isSweeper: z.boolean(),
  canSweep: z.boolean(),
  sweepable: z.number(),
  torpsPerMine: z.number(),
  sweepTurnCost: z.number(),
  sweepBlockedReason: z.string().nullable(),
});
export type OrdnanceMineActionsOutput = z.infer<typeof ordnanceMineActionsOutput>;
export const ordnanceListOutput = z.array(
  z.object({
    sectorNumber: z.number(),
    kind: z.string(),
    /** Catalog display name — the client stops guessing from the key. */
    name: z.string(),
    quantity: z.number(),
    ownerHandle: z.string(),
    expiresAt: z.string().nullable(),
    /**
     * Decay preview (gap #40): the daily job compounds
     * q = floor(q × (1 − decayPerDay)). 0 = this kind does not decay (cloak
     * fields run on `expiresAt` instead).
     */
    decayPerDay: z.number(),
    /** Projected quantity at each horizon day, straight off the domain step. */
    decayProjection: z.array(z.object({ day: z.number(), quantity: z.number() })),
    /** Days until the stack floors to nothing; null = it never does. */
    decayDaysToEmpty: z.number().nullable(),
  })
);

// ---------------------------------------------------------------------------
// Limpet trackers (2026-07-14 design) — plant / list / destroy + the paid
// shipyard sweep (ship.sweepLimpets). Latch/track side effects live in nav.
// ---------------------------------------------------------------------------

export const limpetPlantOutput = z.object({
  player: playerState,
  limpet: z.object({ id: z.string(), sectorNumber, createdAt: z.string() }),
  /** Limpet Trackers left aboard — plants consume inventory, never credits. */
  remaining: z.number(),
});
export type LimpetPlantOutput = z.infer<typeof limpetPlantOutput>;

export const limpetsListOutput = z.object({
  max: z.number(),
  total: z.number(),
  planted: z.array(z.object({ id: z.string(), sectorNumber, createdAt: z.string() })),
  /** Owner intel: target ship class + LAST-KNOWN sector — never live position. */
  attached: z.array(
    z.object({
      id: z.string(),
      targetHandle: z.string(),
      targetShipClass: z.string(),
      lastKnownSector: sectorNumber.nullable(),
      attachedAt: z.string(),
      /** null = never expires (latched from a Warrant planter — epic hull). */
      expiresAt: z.string().nullable(),
    })
  ),
});
export type LimpetsListOutput = z.infer<typeof limpetsListOutput>;

export const limpetDestroyInput = z.object({ limpetId: z.string().uuid() });
export const limpetDestroyOutput = z.object({ destroyed: z.literal(true) });

/** Shipyard sweep: flat fee EVEN IF CLEAN; reveals planter handle + plant sector. */
export const sweepLimpetsOutput = z.object({
  player: playerState,
  cost: z.number(),
  swept: z.array(z.object({ planterHandle: z.string(), plantedSector: sectorNumber })),
});
export type SweepLimpetsOutput = z.infer<typeof sweepLimpetsOutput>;

// ---------------------------------------------------------------------------
// Combat module (S1.3, conflict spec §2) — initiate PvP/PvE.
// ---------------------------------------------------------------------------

export const combatInitiateInput = z
  .object({
    targetPlayerId: z.string().uuid().optional(),
    npcId: z.string().uuid().optional(),
    allowRetreat: z.boolean().default(true),
  })
  .refine((v) => (v.targetPlayerId ? 1 : 0) + (v.npcId ? 1 : 0) === 1, {
    message: "Provide exactly one of targetPlayerId or npcId",
  });
export type CombatInitiateInput = z.infer<typeof combatInitiateInput>;

export const combatOutput = z.object({
  winner: z.enum(["attacker", "defender", "escape"]),
  winProbability: z.number(),
  retreat: z.object({ attempted: z.boolean(), chance: z.number(), succeeded: z.boolean() }),
  loot: z.object({ credits: z.number(), cargo: z.record(z.string(), z.number()) }),
  you: z.object({
    player: playerState,
    /** Pre-fight snapshot (resolver preCombat) — what you brought to the fight. */
    ship: combatStatBlock,
    /** Post-spill losses this fight (resolver effects.attrition). */
    attrition: combatStatBlock,
    /** Resolved combat power (hazards/roles/abilities included). */
    power: z.number(),
    /** Hull lost this fight (hull spec §3.2 spill). */
    hullDamage: z.number(),
    shipDestroyed: z.boolean(),
  }),
  target: z.object({
    name: z.string(),
    kind: z.enum(["player", "npc"]),
    /** Pre-fight snapshot (resolver preCombat) — NPCs included. */
    ship: combatStatBlock,
    /** Post-spill losses this fight (resolver effects.attrition). */
    attrition: combatStatBlock,
    /** Resolved combat power (hazards/roles/abilities included). */
    power: z.number(),
    hullDamage: z.number(),
    destroyed: z.boolean(),
    killed: z.boolean(),
  }),
  /**
   * Bounty settlement (item 18 two-step): `credits` paid to the wallet at the
   * kill (player-posted heads + named-NPC head money); `claims` are FACTION
   * bounties earned as registry claims — redeem in person at the issuing
   * faction's registry sector.
   */
  bounty: z.object({
    credits: z.number(),
    claims: z.array(
      z.object({
        faction: z.enum(["federation", "pirate"]),
        amount: z.number(),
        registrySector: sectorNumber.nullable(),
      })
    ),
  }),
  /** Replay handle: same seed + same state ⇒ same fight. */
  seed: z.number(),
});
export type CombatOutput = z.infer<typeof combatOutput>;

/** Escape-pod destination choice (hull spec §6) — combat.choosePodDestination. */
export const podDestinationInput = z.object({ destination: z.enum(["sector0", "starbase"]) });
export type PodDestinationInput = z.infer<typeof podDestinationInput>;
export const podDestinationOutput = z.object({
  player: playerState,
  ship: shipDetail,
  /** True when the garage was empty and a free SS Starter was granted. */
  starterGranted: z.boolean(),
});
export type PodDestinationOutput = z.infer<typeof podDestinationOutput>;

/** Pending contact state (combat.pending) + commit input-free confirm. */
export const pendingCombatOutput = z
  .object({ npcId: z.string(), npcName: z.string(), expiresAt: z.string() })
  .nullable();

// ---------------------------------------------------------------------------
// Mercenary retinue (mercenaries & trader-interactions spec §2) — mercs.*
// ---------------------------------------------------------------------------

/** One rung of the hire card, priced and gated for THIS player. */
export const mercTierOffer = z.object({
  tierKey: z.string(),
  /** Faction-flavored name for the line recruiting here. */
  name: z.string(),
  bonus: z.number(),
  hireFee: z.number(),
  wagePerTick: z.number(),
  minLevel: z.number(),
  /** False when the player's level or credits fall short. */
  affordable: z.boolean(),
  meetsLevel: z.boolean(),
});
export type MercTierOffer = z.infer<typeof mercTierOffer>;

export const retinueStatus = z
  .object({
    tierKey: z.string(),
    name: z.string(),
    line: z.string(),
    faction: z.enum(["federation", "pirate"]),
    bonus: z.number(),
    wagePerTick: z.number(),
    ticksPaid: z.number(),
    ticksRemaining: z.number(),
    hiredAt: z.string(),
    lastPaidAt: z.string().nullable(),
  })
  .nullable();
export type RetinueStatus = z.infer<typeof retinueStatus>;

export const mercStatusOutput = z.object({
  contract: retinueStatus,
  /** Null when nobody is recruiting in this sector. */
  line: z.object({ faction: z.enum(["federation", "pirate"]), name: z.string() }).nullable(),
  /** Empty when there is no tavern here or the alignment gate closes the door. */
  offers: z.array(mercTierOffer),
  /** Set when the line refuses on reputation grounds (§2.2). */
  blockedReason: z.string().nullable(),
  /** Hours of wages a contract runs at most (§2.3 hard cap). */
  maxContractTicks: z.number(),
});
export type MercStatusOutput = z.infer<typeof mercStatusOutput>;

export const mercHireInput = z.object({ tierKey: z.string().min(1).max(48) });
export const mercHireOutput = z.object({ player: playerState, contract: retinueStatus, fee: z.number() });
export const mercDismissOutput = z.object({ dismissed: z.literal(true) });

// ---------------------------------------------------------------------------
// Trader NPC interactions (spec §4/§5) — npc.traderManifest / trade / rob.
// ---------------------------------------------------------------------------

export const npcIdInput = z.object({ npcId: z.string().uuid() });

export const traderManifestOutput = z.object({
  npcId: z.string(),
  npcName: z.string(),
  tier: z.number(),
  named: z.boolean(),
  rows: z.array(
    z.object({
      key: z.string(),
      name: z.string(),
      contraband: z.boolean(),
      units: z.number(),
      /** Server-priced: what the till charges after the Guild band. */
      buyUnitPrice: z.number(),
      /** Null = the trader will not buy it back (contraband, §4.2). */
      sellUnitPrice: z.number().nullable(),
      volumePerUnit: z.number(),
    })
  ),
  transactionsUsed: z.number(),
  transactionsRemaining: z.number(),
  /** §5.1 preview — the odds they hand it over without a fight. */
  robYieldChance: z.number(),
  winProbability: z.number(),
});
export type TraderManifestOutput = z.infer<typeof traderManifestOutput>;

export const npcTradeInput = z.object({
  npcId: z.string().uuid(),
  side: z.enum(["buy", "sell"]),
  commodity: z.string().min(1).max(48),
  units: z.number().int().positive(),
});

export const npcTradeOutput = z.object({
  player: playerState,
  side: z.enum(["buy", "sell"]),
  commodity: z.string(),
  units: z.number(),
  unitPrice: z.number(),
  total: z.number(),
  contraband: z.boolean(),
  xpGained: z.number(),
  transactionsRemaining: z.number(),
});
export type NpcTradeOutput = z.infer<typeof npcTradeOutput>;

export const npcRobOutput = z.object({
  player: playerState,
  yielded: z.boolean(),
  yieldChance: z.number(),
  winProbability: z.number(),
  combat: z
    .object({
      winner: z.enum(["attacker", "defender"]),
      seed: z.number(),
      hullDamage: z.number(),
      shipDestroyed: z.boolean(),
    })
    .nullable(),
  lootCredits: z.number(),
  lootCargo: z.record(z.string(), z.number()),
  contrabandLooted: z.object({ key: z.string(), units: z.number() }).nullable(),
  consequences: z.object({
    alignmentDelta: z.number(),
    pirateStandingGain: z.number(),
    guildStandingLoss: z.number(),
    /** True when the Federation added this to your board (§5.3 heat regions). */
    wanted: z.boolean(),
    bountyAmount: z.number(),
  }),
  xpGained: z.number(),
  mercsDeserted: z.boolean(),
});
export type NpcRobOutput = z.infer<typeof npcRobOutput>;

// ---------------------------------------------------------------------------
// Warp leg (S1.3) — warp / warpPreview / scanner over ship drive tech.
// ---------------------------------------------------------------------------

export const warpInput = z.object({
  toSector: sectorNumber,
  /** Tesseract instant jump (flat 25 turns) instead of hop-by-hop warp. */
  useTesseract: z.boolean().optional(),
  /** Smuggling spec §4: pay customs off automatically if scanned while carrying. */
  autoBribe: z.boolean().optional(),
  /**
   * starnav-spec §7 telemetry (additive): which surface launched the warp.
   * Structural only — lands in game_log details so "do players navigate from
   * the map" is measurable. Absent (2.x clients) reads as legacy.
   */
  source: z.enum(["chart", "legacy"]).optional(),
});
export type WarpInput = z.infer<typeof warpInput>;

export const warpOutput = z.object({
  player: playerState,
  sector: sectorView,
  route: z.array(sectorNumber),
  /** Original planned hop count before any interruption truncate. */
  plannedHops: z.number(),
  /** Hops actually flown (= route.length). */
  hopsCompleted: z.number(),
  cost: z.number(),
  refunded: z.number(),
  interrupted: z.boolean(),
  xpAwarded: z.number(),
  hazardDamage: hazardDamageReport,
  encounter: encounterReport,
  npcEncounter: npcEncounterReport,
});
export type WarpOutput = z.infer<typeof warpOutput>;

export const warpPreviewInput = z.object({ toSector: sectorNumber });
/**
 * #501: a `warpPreview.route` hop through a sector the caller has never
 * visited. Warp does not mark intermediates visited, so naming them would map
 * corridors (one-way links included) for free; the hop count, cost and
 * hazards stay exact. Pre-2.11 clients print the route verbatim, so they show
 * "-1" for these hops (cosmetic) — `routeMasked` is the shape to render.
 */
export const MASKED_ROUTE_HOP = -1;
export const warpPreviewOutput = z.object({
  reachable: z.boolean(),
  /** Personal visit — chart / list tint. Not the sole warp gate after #584. */
  visited: z.boolean(),
  /**
   * #584 (additive): destination sector holds a corp-owned planet for this
   * captain — the shared corp nav buoy. Older clients ignore the field.
   */
  corpBuoy: z.boolean().optional(),
  /**
   * #584 (additive): destination allowed for warp/tesseract
   * (`visited || corpBuoy`). Older clients key off `visited` alone.
   */
  allowed: z.boolean().optional(),
  /** Hops after the current sector, destination last; unvisited hops are {@link MASKED_ROUTE_HOP}. */
  route: z.array(z.number().int()),
  /** #501 (additive): the same hops with unvisited ones as null — render them as "?". */
  routeMasked: z.array(sectorNumber.nullable()).optional(),
  distance: z.number(),
  /** Null when no warp drive is installed. */
  cost: z.number().nullable(),
  /** Null when no tesseract drive is installed. */
  tesseractCost: z.number().nullable(),
  /** MATERIALIZED turns (lazy cycle-boundary regen computed read-only — no write; the warp mutation still owns the reset). */
  turnsRemaining: z.number(),
  /**
   * THE client's Execute gate: drive installed && turnsRemaining >= cost &&
   * destination allowed (`visited` or #584 corp buoy). True here means the
   * jump executes.
   */
  canAfford: z.boolean(),
  /** Same gate for the tesseract quote (allowed included — the gate is shared). */
  tesseractCanAfford: z.boolean(),
  /** Installed warp drive level (0 when uninstalled) — preview card display. */
  warpLevel: z.number(),
  warpOptimizerInstalled: z.boolean(),
  /**
   * ⚠ hazard markers for route sectors the player KNOWS (visited map data).
   * Previews NEVER carry deployables intel — StarNav ≥2 scans are the only
   * deployables source (2026-07-14 ruling; v1's fighter intel died with
   * sector fighters).
   */
  hazards: z.array(z.object({ sectorNumber, hazardTypes: z.array(z.string()) })),
});
export type WarpPreviewOutput = z.infer<typeof warpPreviewOutput>;

export const scannerOutput = z.object({
  level: z.number(),
  range: z.number(),
  /** Includes the CURRENT sector as a hop-0 entry (distance 0, full detail). */
  sectors: z.array(
    z.object({
      number: sectorNumber,
      distance: z.number(),
      detail: z.enum(["empty", "poi", "full"]),
      region: z.string().nullable(),
      /** Sector territory (federation | pirate | unincorporated) — map halos. */
      territory: z.string().nullable(),
      /**
       * World-grid coordinates (gap #38): the sweep map lays contacts out on
       * their TRUE bearing instead of spreading them evenly around the ring.
       */
      gridX: z.number(),
      gridY: z.number(),
      /** Linked sector numbers, restricted to the returned set (no intel beyond scan range). */
      connections: z.array(sectorNumber),
      portCount: z.number().nullable(),
      /**
       * Player-built trading posts here. A post is a real destination — you
       * can buy off its shelves or rob its till — so StarNav marks it the way
       * it marks a port; before this a shop was invisible at every range.
       */
      tradingPostCount: z.number().nullable(),
      planetCount: z.number().nullable(),
      landmarkCount: z.number().nullable(),
      playerCount: z.number().nullable(),
      npcCount: z.number().nullable(),
      /** PIRATE contacts among npcCount — null below full detail. */
      hostileNpcCount: z.number().nullable(),
    })
  ),
  /**
   * Ghost contacts (gap #38, v1's outer ring): sectors ONE HOP beyond the
   * resolved sweep — a number and a bearing, nothing else. Empty below
   * STARNAV_GHOST_CONTACT_LEVEL, and empty when the sweep already covers
   * everything reachable.
   */
  ghostContacts: z.array(
    z.object({
      number: sectorNumber,
      /** 8-point compass bearing (N/NE/E/SE/S/SW/W/NW) from the player. */
      bearing: z.string(),
    })
  ),
});
export type ScannerOutput = z.infer<typeof scannerOutput>;

// ---------------------------------------------------------------------------
// STARNAV 2002 chart (3.0 E11, starnav-spec v1.0 §3 / §4 / §7) — THE one copy
// of the chart contract. `nav.chart` is ADDITIVE beside `nav.scanner`; a 2.x
// client never calls it. The chart is a cache of what the captain was already
// told (never a new source of truth), masked per §8: only sectors with a
// sector_visits or sector_chart row for THIS captain are ever returned.
// ---------------------------------------------------------------------------

/**
 * The layer table and the detail ladder are DOMAIN rules (`@bbs/domain`
 * chart.ts owns `layersForLevel` + `mergeChartRow`); re-exported here so the
 * wire schema, the Shipyard's per-level layer names and the client all read
 * the ONE copy. The zod enums below are built from those tuples.
 */
export { CHART_LAYERS, CHART_LAYER_MIN_LEVEL, CHART_LAYER_TITLES, CHART_DETAILS } from "@bbs/domain";
/**
 * Control colouring (STARNAV memo reply 4): THE rule that turns a
 * `ChartSector` into unexplored / explored / mine / enemy / contested. The
 * client passes the wire sector straight in — never re-derive it.
 */
export { SECTOR_CONTROL_STATES, sectorControlState, type SectorControlState, type SectorControlInput } from "@bbs/domain";

/** §3.2 `detail` — best resolution ever achieved for the sector (never downgraded). */
export const chartDetail = z.enum(CHART_DETAILS);
export type ChartDetail = z.infer<typeof chartDetail>;

/**
 * §4 layer keys, in unlock order. The SERVER names which are unlocked for the
 * captain's effective StarNav level; the client only draws what it is given.
 * `chart`/`trail` are level 0; the rest follow the §4 table.
 */
export const chartLayer = z.enum(CHART_LAYERS);
export type ChartLayer = z.infer<typeof chartLayer>;

/**
 * §8 payload cap: a 16k-sector chart is 11 pages on first load, then `since`
 * diffs. Lowered from 2,000 in E11 leg 5: with price memory on a pessimistic
 * mix (a priced port on 1 in 4 known sectors, uuid ids) 2,000 rows measured
 * ~1.07 MB/page; 1,500 keeps every page under 1 MB.
 */
export const CHART_PAGE_SIZE = 1500;

/** §3.2 price memory — written at quote time for THIS captain only (L3). */
export const chartPriceMemory = z.record(
  z.string(), // portId
  z.record(
    z.string(), // commodity
    z.object({ buy: z.number().nullable(), sell: z.number().nullable(), at: z.string() })
  )
);
export type ChartPriceMemory = z.infer<typeof chartPriceMemory>;

/** One known sector: the `sector_chart` row joined with the captain's `sector_visits` facts. */
export const chartSector = z.object({
  number: sectorNumber,
  detail: chartDetail,
  /** Best-resolution timestamp (ISO). Null for a visited-only row the sweep never resolved. */
  seenAt: z.string().nullable(),
  region: z.string().nullable(),
  territory: z.string().nullable(),
  gridX: z.number().nullable(),
  gridY: z.number().nullable(),
  /** Out-links restricted to sectors the captain may know (§8). */
  links: z.array(sectorNumber),
  poi: z
    .object({
      ports: z.number().nullable(),
      tradingPosts: z.number().nullable(),
      planets: z.number().nullable(),
      landmarks: z.number().nullable(),
    })
    .nullable(),
  /** Dated live facts from the last full/scan resolution — drawn with age, never as live. */
  live: z
    .object({ players: z.number().nullable(), npcs: z.number().nullable(), hostileNpcs: z.number().nullable(), seenAt: z.string() })
    .nullable(),
  hazards: z.array(z.string()),
  /** Kind + quantity only — owner is never stored (2026-07-14 ruling). */
  deployables: z.array(z.object({ kind: z.string(), quantity: z.number() })),
  prices: chartPriceMemory.nullable(),
  /**
   * {portId: name} for every port id present in `prices` (resolved at read
   * time; names are static and the captain quoted those ports). Omitted when
   * the sector has no price memory. Optional (switch PR #574).
   */
  portNames: z.record(z.string(), z.string()).optional(),
  // ── from sector_visits (authoritative for "visited") ──
  visited: z.boolean(),
  visitCount: z.number(),
  lastVisitedAt: z.string().nullable(),
  favorite: z.boolean(),
  favoriteTag: z.string().nullable(),
  hasNote: z.boolean(),
  // ── ownership marks (L0 chart layer) ──
  ownedPlanets: z.number(),
  corpPlanets: z.number(),
  /** Ports held by the captain (they took it) or by the captain's corp. */
  portsHeld: z.number(),
  /**
   * Of `portsHeld`, the ones the captain's corp holds that a CORPMATE took
   * (ports are only ever corp-held; capturedBy is the provenance). Live —
   * it is the captain's own side's data. Optional (control colouring).
   */
  corpPortsHeld: z.number().optional(),
  /**
   * The captain's OWN units in the sector right now: deployed ordnance
   * (sum of quantities, unexpired), planted limpets, nav beacons. Live — own
   * data only; other captains' deployable owners are never revealed.
   * Optional (control colouring).
   */
  myDeployables: z.number().optional(),
  /**
   * Enemy control AS LAST SEEN: planets owned by captains outside the
   * captain's corp and ports held outside it, counted at the captain's last
   * poi+ sighting (arrival / active scan / sweep) with their corp AT that
   * time. Never a live feed, never names a holder. Null when the captain
   * never resolved the sector at poi+ since this landed. Optional.
   */
  enemyControl: z.object({ planets: z.number(), ports: z.number(), at: z.string() }).nullable().optional(),
  /**
   * Player-bestowed sector name (cartographers_mark) — only for sectors the
   * captain was shown it in (visited, or resolved by an active scan); null
   * otherwise. Optional (added after the contract landed; leg 1 sends it).
   */
  name: z.string().nullable().optional(),
});
export type ChartSector = z.infer<typeof chartSector>;

export const chartInput = z.object({
  /** ISO cursor: only rows changed after this instant (first load = omitted). */
  since: z.string().optional(),
  /** Page cursor returned by the previous page; omitted on the first page. */
  cursor: z.string().optional(),
});
export type ChartInput = z.infer<typeof chartInput>;

export const chartOutput = z.object({
  /** EFFECTIVE StarNav level (device + sensor_mastery), as `nav.scanner` reports it. */
  level: z.number(),
  range: z.number(),
  me: z.object({ sector: sectorNumber, gridX: z.number().nullable(), gridY: z.number().nullable() }),
  /** §4 layers the server unlocked for this captain — the client draws exactly these. */
  layersUnlocked: z.array(chartLayer),
  /** This page of known sectors (≤ CHART_PAGE_SIZE). */
  sectors: z.array(chartSector),
  /** Present when more pages follow. */
  nextCursor: z.string().nullable(),
  /** The instant this page was computed — pass back as `since` on the next refresh. */
  asOf: z.string(),
  /**
   * The live sweep — today's `nav.scanner` shape, unchanged (§7). Present on
   * every call made WITHOUT a `cursor` (first load AND every `since` refresh,
   * so the ring never goes stale after a move); omitted on cursor pages.
   */
  sweep: scannerOutput.optional(),
});
export type ChartOutput = z.infer<typeof chartOutput>;

/**
 * `portServices.buyIntel` input (STARNAV §9 Q1, E11 leg 6 — additive). Omit
 * the whole input (every 2.x client) or `sector` → today's five-nearest
 * reveal, byte-identical. With `sector` → "Buy the visit": exactly that
 * unvisited sector at the same intel price. Refusals: NOT_FOUND for a sector
 * that does not exist; CONFLICT + `gameCode: "ALREADY_CHARTED"` for one the
 * captain has already visited.
 */
export const buyIntelInput = z
  .object({
    sector: sectorNumber.optional(),
  })
  .optional();
export type BuyIntelInput = z.infer<typeof buyIntelInput>;

/** `error.data.gameCode` when a targeted buyIntel names a sector already visited. */
export const INTEL_ALREADY_CHARTED_GAME_CODE = "ALREADY_CHARTED";

/**
 * starnav-spec §7 telemetry: `nav.chartEvent` — a no-op mutation whose only
 * effect is its game_log row (structural fields, no free text). Fire-and-
 * forget from the client; failures are ignored there.
 */
export const chartEventInput = z.discriminatedUnion("event", [
  z.object({ event: z.literal("open"), mode: z.enum(["panel", "full"]) }),
  z.object({ event: z.literal("layer"), layer: chartLayer, on: z.boolean() }),
]);
export type ChartEventInput = z.infer<typeof chartEventInput>;

// ---------------------------------------------------------------------------
// Explored-sectors browser (gap #31) — the whole of sector_visits, paged and
// filterable, with what each charted sector actually holds. The 8-entry
// "Recent Sectors" strip was the only window onto this table.
// ---------------------------------------------------------------------------

export const EXPLORED_SECTORS_MAX_LIMIT = 100;

export const exploredSectorsInput = z
  .object({
    limit: z.number().int().min(1).max(EXPLORED_SECTORS_MAX_LIMIT).default(25),
    offset: z.number().int().min(0).default(0),
    /** Matches a sector number, its bestowed name, or the captain's own note. */
    search: z.string().trim().max(64).optional(),
    /** Region key filter (fed_core, middle, …). */
    region: z.string().max(32).optional(),
    /** Starred sectors only. */
    favorite: z.boolean().optional(),
    /** Favorites carrying this tag (case-insensitive) — implies starred. */
    tag: z.string().trim().min(1).max(FAVORITE_TAG_MAX_LENGTH).optional(),
    /** Sectors that hold something — narrows a 2,000-row chart to the useful part. */
    has: z.enum(["port", "planet", "landmark", "wormhole", "note"]).optional(),
    sort: z.enum(["recent", "number", "visits", "oldest"]).default("recent"),
  })
  .default({});

export const exploredSectorRow = z.object({
  number: sectorNumber,
  region: z.string(),
  territory: z.string(),
  /** Player-bestowed sector name (Cartographer's Mark), null when unnamed. */
  playerName: z.string().nullable(),
  firstVisitedAt: z.string(),
  lastVisitedAt: z.string(),
  visitCount: z.number(),
  note: z.string().nullable(),
  favorite: z.boolean(),
  /** The captain's tag on a starred sector (#416), null when untagged. */
  favoriteTag: z.string().nullable(),
  ports: z.array(z.object({ name: z.string(), archetype: z.string() })),
  planets: z.array(z.object({ name: z.string(), mine: z.boolean() })),
  landmarks: z.array(z.object({ name: z.string(), landmarkType: z.string() })),
  /** Wormhole mouths reachable FROM this sector. */
  wormholes: z.number(),
});

export const exploredSectorsOutput = z.object({
  sectors: z.array(exploredSectorRow),
  /** Rows matching the filter (not the page). */
  total: z.number(),
  /** Every sector this captain has ever charted, filters ignored. */
  chartedTotal: z.number(),
  hasMore: z.boolean(),
  /** Region keys present in the captain's chart — the filter's option list. */
  regions: z.array(z.string()),
  /** The captain's favorite tags with counts (#416) — the tag filter's option list. */
  tags: z.array(z.object({ tag: z.string(), count: z.number() })),
});
export type ExploredSectorsOutput = z.infer<typeof exploredSectorsOutput>;

// ---------------------------------------------------------------------------
// Ship module (S1.3) — shipyard / garage / upgrades / drives / rename / repair.
// ---------------------------------------------------------------------------

// shipTech / shipDetail live up top (meOutput embeds them).

export const techhubModuleRow = z.object({
  key: z.string(),
  name: z.string(),
  cost: z.number(),
  minLevel: z.number(),
  factionLock: z.enum(["federation", "pirate"]).nullable(),
  description: z.string(),
  installed: z.boolean(),
  canInstall: z.boolean(),
  denial: z.string().nullable(),
});
export const techhubCatalogOutput = z.object({
  playerLevel: z.number(),
  modules: z.array(techhubModuleRow),
});
export type TechhubCatalogOutput = z.infer<typeof techhubCatalogOutput>;

/**
 * One rung of a stat-upgrade ladder for the ACTIVE ship (v2.0.7): gains/costs
 * come from the domain upgradeLadder, costs already carry the §4 faction
 * service discount — displayed price == what ship.upgrade charges.
 */
const upgradeLadderTier = z.object({ tier: z.number(), gain: z.number(), cost: z.number() });
const upgradeStatLadder = z.object({
  /** Purchased tier for this stat on the active ship (0–5). */
  tier: z.number(),
  /** The full 5-rung ladder; rungs ≤ tier are already purchased. */
  tiers: z.array(upgradeLadderTier),
});

/**
 * Hull-swap quote (#349 trade-in + #350 drive refit) — the domain
 * quoteHullSwap ON THE WIRE. Server-computed; buyShip charges exactly this.
 * Clients render it verbatim (no client-side price math).
 */
export const hullSwapQuote = z.object({
  sticker: z.number(),
  /** Credit applied for the old hull (0 when it is kept). */
  tradeInCredit: z.number(),
  /** What the old hull would fetch if traded in. */
  tradeInValue: z.number(),
  refitFee: z.number(),
  /**
   * #396 (next season): refund for the old hull's stat rungs, credited only
   * when it is traded in (0 when kept / on galaxies without the rule).
   * Optional on the wire: additive, older clients ignore it.
   */
  rungRefund: z.number().optional(),
  /** What the old hull's rungs would refund if traded in (shown even when kept). */
  rungRefundValue: z.number().optional(),
  /** sticker − tradeInCredit − rungRefund + refitFee; negative = the yard pays the difference. */
  netCost: z.number(),
  hasOldHull: z.boolean(),
  oldHullKept: z.boolean(),
  /** requested | no_trade_in_value | drive_wont_fit (null = traded in / no old hull). */
  keptReason: z.string().nullable(),
  drives: z.array(
    z.object({ drive: z.string(), level: z.number(), value: z.number(), transfers: z.boolean(), fee: z.number() })
  ),
  cargo: z.object({ volume: z.number(), capacity: z.number(), fits: z.boolean() }),
  /** Non-null = buying is refused with this message. */
  blocked: z.string().nullable(),
});
export type HullSwapQuote = z.infer<typeof hullSwapQuote>;

export const shipyardCatalogOutput = z.object({
  port: z.object({ id: z.string(), name: z.string(), archetype: z.string(), faction: z.string() }),
  hulls: z.array(
    z.object({
      key: z.string(),
      name: z.string(),
      role: z.string(),
      /** Hull line faction — mixed-line starports (Merchant Exchange) stock both. */
      faction: z.string().nullable(),
      tier: z.number(),
      cost: z.number(),
      xpRequired: z.number(),
      baseStats: statBlock,
      /** Per-stat upgrade cap FRACTIONS (domain ShipClassRow.upgradeCaps) — max = base + floor(base × cap). Declared so zod stops stripping it (v2.0.7: stat projections were fabricated client-side). */
      upgradeCaps: statBlock,
      escape: z.number(),
      /** Signature ability (T3+; catalog data) — display + purchase decisions. */
      specialAbility: z.object({ type: z.string(), value: z.number(), description: z.string() }).nullable(),
      canPurchase: z.boolean(),
      denial: z.string().nullable(),
      /**
       * What unlocks this hull's tier (W3 #379): a level gate ("Level 85") or
       * a Legend gate ("Legend 5", T7). Optional: absent on epic rows and
       * from older servers.
       */
      unlock: z.object({ kind: z.enum(["level", "legend"]), value: z.number(), label: z.string() }).optional(),
      /** Epic hulls (grant-only): rendered at the BOTTOM of the browser. */
      epic: z.boolean().optional(),
      /** Epic tease: false = "???" silhouette (name/stats redacted server-side) until someone in the galaxy is commissioned one. */
      revealed: z.boolean().optional(),
      /**
       * Hull-swap quotes from the ACTIVE ship (#349/#350), for both choices of
       * the "keep old hull" toggle. Absent on epic rows (never for sale);
       * additive — pre-#349 clients never read it.
       */
      swap: z.object({ tradeIn: hullSwapQuote, keep: hullSwapQuote }).optional(),
      /**
       * #353 "+N holds ≈ +X credits/turn on your route": this hull's holds vs
       * the active ship's, priced by the guided-run planner on the best fresh
       * run within reach (est.). Null/absent = no route context; additive.
       */
      routeValue: z
        .object({ holds: z.number(), holdsDelta: z.number(), creditsPerTurn: z.number(), creditsPerTurnDelta: z.number() })
        .nullable()
        .optional(),
    })
  ),
  /**
   * Drive install/upgrade catalog (v2.0.4) — the domain ShipCatalog.drives
   * block ON THE WIRE, one copy: clients derive the warp/tesseract/StarNav
   * cards from this instead of mirroring costs in constants. Quoted prices
   * exclude the §4 faction service discount (parity with hull stickers is
   * handled per-card; installDrive stays the price authority).
   */
  drives: z.object({
    warp: z.object({
      installCost: z.number(),
      minHullTier: z.number(),
      minXp: z.number(),
      upgradeCostPerLevel: z.number(),
      maxLevel: z.number(),
    }),
    tesseract: z.object({ installCost: z.number(), minHullTier: z.number(), minLevel: z.number() }),
    starnav: z.object({
      installCost: z.number(),
      upgradeCostPerLevel: z.number(),
      maxLevel: z.number(),
      xpGates: z.array(z.number()),
    }),
  }),
  /**
   * Next install/upgrade step per drive for the ACTIVE ship, §4 faction
   * service discount INCLUDED — exactly what installDrive charges. The display
   * source for drive prices (`drives` above stays undiscounted config).
   * null = installed and maxed.
   */
  drivePrices: z.object({
    warp: z.object({ level: z.number(), cost: z.number() }).nullable(),
    tesseract: z.object({ level: z.number(), cost: z.number() }).nullable(),
    starnav: z.object({ level: z.number(), cost: z.number() }).nullable(),
  }),
  /**
   * #587 — remaining drive steps for the ACTIVE ship through max level,
   * §4 discount included, with cumulative cost. Additive; older clients
   * keep using drivePrices alone.
   */
  driveLadders: z
    .object({
      warp: z.array(z.object({ level: z.number(), cost: z.number(), cumulativeCost: z.number() })),
      tesseract: z.array(z.object({ level: z.number(), cost: z.number(), cumulativeCost: z.number() })),
      starnav: z.array(z.object({ level: z.number(), cost: z.number(), cumulativeCost: z.number() })),
    })
    .optional(),
  /**
   * Stat-upgrade ladders for the ACTIVE ship (v2.0.7, one-copy guardrail):
   * the domain upgradeLadder ON THE WIRE — clients derive the hold/combat
   * capacity cards from this instead of stubbing them empty.
   */
  upgrades: z.object({
    holds: upgradeStatLadder,
    shields: upgradeStatLadder,
    fighters: upgradeStatLadder,
    torps: upgradeStatLadder,
  }),
  /** Rename fee from the catalog (v2.0.7) — the client label quotes this, never a constant. */
  renameCost: z.number(),
  /**
   * Restock bay unit prices, §4 service discount included (v2.0.7): the
   * pre-purchase display source — restockShipOutput.prices remains the
   * post-purchase authority.
   */
  restock: z.object({ perFighter: z.number(), perTorp: z.number() }),
});
export type ShipyardCatalogOutput = z.infer<typeof shipyardCatalogOutput>;

export const buyShipInput = z.object({
  classKey: z.string().min(1).max(64),
  name: z.string().max(64).optional(),
  /**
   * #349: false = trade the old hull in against the price (drives move for
   * the refit fee); true = park it in the garage at full price (drives still
   * move). OMITTED (pre-#349 clients, e.g. Play 2.6.0) = the legacy purchase
   * exactly: hull parked with its drives, full price, cargo squeezed to fit.
   */
  keepOldHull: z.boolean().optional(),
});
export const buyShipOutput = z.object({
  ship: shipDetail,
  player: playerState,
  /** Cargo units destroyed by the legacy squeeze (flag omitted); always 0 when keepOldHull is sent. */
  cargoLostUnits: z.number(),
  /** What this purchase actually charged/credited (#349/#350); absent on the legacy path. */
  swap: hullSwapQuote.optional(),
});

export const shipIdInput = z.object({ shipId: z.string().uuid() });
/**
 * ship.switch (#380 hull-swap bay): `moveCargo` asks the bay to carry the
 * active hull's cargo across. Honoured only at a starbase you OWN with the
 * bay bought; omitted (every pre-bay client) = the plain switch.
 */
export const switchShipInput = shipIdInput.extend({ moveCargo: z.boolean().optional() });
/** Additive: units the bay carried across (absent on a plain switch). */
export const switchShipOutput = shipDetail.extend({ cargoMovedUnits: z.number().int().optional() });
export const sellShipOutput = z.object({ creditsReceived: z.number(), player: playerState });

export const garageOutput = z.object({ ships: z.array(shipDetail) });

export const upgradeShipInput = z.object({
  stat: z.enum(["holds", "shields", "fighters", "torps"]),
  /** Target tier after the purchase (#587). Omit = next rung only (legacy). */
  toTier: z.number().int().positive().optional(),
});
export const upgradeShipOutput = z.object({
  ship: shipDetail,
  player: playerState,
  tier: z.number(),
  gain: z.number(),
  cost: z.number(),
});

export const driveInput = z.object({
  drive: z.enum(["warp", "tesseract", "starnav"]),
  /** Target level after install/upgrade (#587). Omit = next step only (legacy). */
  toLevel: z.number().int().positive().optional(),
});
export const driveOutput = z.object({ ship: shipDetail, player: playerState, cost: z.number(), level: z.number() });

export const renameShipInput = z.object({ name: z.string().max(64) });
/** cost = catalog.renameCost, what the rename actually charged (v2.0.7: the client toast read a missing field and reported false failure). */
export const renameShipOutput = z.object({ ship: shipDetail, player: playerState, cost: z.number() });

export const repairOutput = z.object({
  ship: shipDetail,
  player: playerState,
  cost: z.number(),
  /** Per-stat amounts restored by THIS repair (v2.0.7) — zeros when nothing was missing. */
  repaired: z.object({ shields: z.number(), fighters: z.number(), torps: z.number(), hull: z.number() }),
});

/**
 * Restock bays (walkthrough item 20): buy fighters/torpedoes at any
 * shipyard-service port, WALLET-ONLY, clamped to the maxStatsFor ceilings
 * (purchased stat tiers included). Requested quantities above the ship's
 * remaining room are clamped — you pay only for what loads.
 */
export const restockShipInput = z
  .object({
    fighters: z.number().int().min(0).max(100_000).default(0),
    torps: z.number().int().min(0).max(100_000).default(0),
  })
  .refine((v) => v.fighters > 0 || v.torps > 0, { message: "Request at least one fighter or torpedo" });
export type RestockShipInput = z.infer<typeof restockShipInput>;

export const restockShipOutput = z.object({
  ship: shipDetail,
  player: playerState,
  /** What actually loaded after clamping to the stat ceilings. */
  bought: z.object({ fighters: z.number(), torps: z.number() }),
  cost: z.number(),
  /** Catalog unit prices — the client renders these, never a local copy. */
  prices: z.object({ perFighter: z.number(), perTorp: z.number() }),
});
export type RestockShipOutput = z.infer<typeof restockShipOutput>;

/**
 * Jettison Mining Workers (factions spec §2 deed — gap inventory #9): vent
 * workers into space for `factions.jettisonWorkerAlignment` (−10) alignment
 * each, clamped at ±1000. `alignmentDelta` is what the clamp APPLIED — the
 * client renders it, never a local N×10.
 */
export const jettisonWorkersInput = z.object({ quantity: z.number().int().min(1).max(100_000) });
export type JettisonWorkersInput = z.infer<typeof jettisonWorkersInput>;

export const jettisonWorkersOutput = z.object({
  player: playerState,
  jettisoned: z.number(),
  alignmentDelta: z.number(),
  workersRemaining: z.number(),
  inventory: z.record(z.string(), z.number()),
});
export type JettisonWorkersOutput = z.infer<typeof jettisonWorkersOutput>;

/**
 * Captain's Log (#345) — the season's gate table against the caller's XP
 * and pace. Levels come from the galaxy's `progression` config; copy from
 * domain LEVEL_GATE_DESCRIPTIONS. Clients render, never recompute.
 */
export const unlockStepState = z.object({
  contentKind: z.string(),
  contentKey: z.string(),
  minLevel: z.number(),
  title: z.string(),
  detail: z.string(),
  xpRequired: z.number(),
  xpToGo: z.number(),
  unlocked: z.boolean(),
  /** Days to clear it at `pace.xpPerDay` (0 once unlocked, null at zero pace). */
  daysAtPace: z.number().nullable(),
});
export type UnlockStepState = z.infer<typeof unlockStepState>;

export const nextUnlocksOutput = z.object({
  level: z.number(),
  xp: z.number(),
  maxLevel: z.number().nullable(),
  /** Total XP the CURRENT level started at — with nextLevelXp, the bar's bounds. */
  levelXp: z.number(),
  /** XP the NEXT level needs (null at the cap). */
  nextLevelXp: z.number().nullable(),
  pace: z.object({
    xpPerDay: z.number(),
    /** `recent` = the captain's own last full days; `reference` = the season's tuning rate. */
    source: z.enum(["recent", "reference"]),
    daysMeasured: z.number(),
  }),
  /** The next (up to) three locked gates, lowest level first. */
  next: z.array(unlockStepState),
  /** The whole ladder, lowest level first — the tap-through list. */
  ladder: z.array(unlockStepState),
  /**
   * #377 — the Legend half of the log: what Legend ranks open past the cap
   * (domain LEGEND_UNLOCKS, the one table). `show` = the captain is at or
   * near the cap (or already a Legend), so the card should render it.
   * Additive: 2.6.0/2.7.0 never read it. Absent on uncapped curves.
   */
  legend: z
    .object({
      show: z.boolean(),
      rank: z.number(),
      xpIntoRank: z.number(),
      xpStep: z.number(),
      unlocks: z.array(
        z.object({
          key: z.string(),
          minLegend: z.number(),
          kind: z.enum(["content", "cosmetic"]),
          title: z.string(),
          detail: z.string(),
          unlocked: z.boolean(),
          xpRequired: z.number(),
          xpToGo: z.number(),
          daysAtPace: z.number().nullable(),
        })
      ),
    })
    .optional(),
});
export type NextUnlocksOutput = z.infer<typeof nextUnlocksOutput>;

/** Guided first trade run (#427): one suggested run, or null when nothing in reach profits. */
const routeStopState = z.object({
  portId: z.string(),
  name: z.string(),
  archetype: z.string(),
  sectorNumber: z.number(),
  unitPrice: z.number(),
});
export const tradeRouteHintOutput = z
  .discriminatedUnion("kind", [
    z.object({
      kind: z.literal("sell"),
      commodity: z.string(),
      units: z.number(),
      avgCost: z.number(),
      sell: routeStopState,
      path: z.array(z.number()),
      estProceeds: z.number(),
      estProfit: z.number(),
    }),
    z.object({
      kind: z.literal("buy"),
      commodity: z.string(),
      units: z.number(),
      buy: routeStopState,
      sell: routeStopState,
      pathToBuy: z.array(z.number()),
      pathToSell: z.array(z.number()),
      estCost: z.number(),
      estProceeds: z.number(),
      estProfit: z.number(),
    }),
  ])
  .nullable();
export type TradeRouteHintOutput = z.infer<typeof tradeRouteHintOutput>;

// ---------------------------------------------------------------------------
// #380 luxury catalog — storefront + purchase. Every gate is server-evaluated;
// the client renders rows verbatim (price, effect, gate reason).
// ---------------------------------------------------------------------------

// One copy of the key vocabulary: @bbs/domain LUXURY_ITEM_KEYS.
export const luxuryItemKey = z.enum(LUXURY_ITEM_KEYS);

export const luxuryStoreRow = z.object({
  key: luxuryItemKey,
  name: z.string(),
  price: z.number(),
  vendor: z.enum(["blackmarket", "stardock"]),
  description: z.string(),
  durationHours: z.number().nullable(),
  minLegendRank: z.number().int(),
  soldHere: z.boolean(),
  canBuy: z.boolean(),
  /** Why it can't be bought right now (null = buyable). */
  denial: z.string().nullable(),
  owned: z.object({
    active: z.boolean(),
    expiresAt: z.string().nullable(),
    portId: z.string().nullable(),
    portName: z.string().nullable(),
    module: z.string().nullable(),
  }),
});

export const luxuryStorefrontOutput = z.object({
  enabled: z.boolean(),
  legendRank: z.number().int(),
  items: z.array(luxuryStoreRow),
  forgeTargets: z.array(z.object({ portId: z.string(), name: z.string(), sectorNumber: z.number().int() })),
  moduleChoices: z.array(z.object({ key: z.string(), name: z.string() })),
});
export type LuxuryStorefrontOutput = z.infer<typeof luxuryStorefrontOutput>;

export const luxuryBuyInput = z.object({
  key: luxuryItemKey,
  /** forged_credentials: the Stardock the papers clear. */
  portId: z.string().uuid().optional(),
  /** module_slot: which fitted module the second slot carries. */
  moduleKey: z.string().min(1).max(48).optional(),
});

export const luxuryBuyOutput = z.object({
  player: playerState,
  key: luxuryItemKey,
  cost: z.number(),
  expiresAt: z.string().nullable(),
  portId: z.string().nullable(),
  module: z.string().nullable(),
});

// 3.0 E7 (#513): THE panel registry + the `users.ui_layout` record. Browser-safe
// (zod only), so it rides this half and reaches clients via "@bbs/contracts/schemas".
export * from "./ui-layout.js";

// Built-in accounts (`auth.*` router, AUTH_MODE=local). Browser-safe (zod only).
export * from "./auth.js";

// A self-hosted BBS describing itself and being claimed (`site.*`, `setup.*`). Browser-safe (zod only).
export * from "./setup.js";
