/**
 * App Check observability — the measurement layer that 2026-08-04 proved we
 * needed.
 *
 * Background: prod flipped `APP_CHECK_ENFORCE=true` and every player 401'd
 * within seconds, because Android had never once minted an App Check token
 * (the Play Console ↔ Cloud project link was missing). `appCheckVerified` was
 * computed in auth.ts and read by NOTHING, so there was no way to know that
 * before the flip. This module makes the answer countable:
 *
 *   "what fraction of authenticated requests would enforcement 401 right now,
 *    split by client family?"
 *
 * Two consumers:
 *  1. `auth.ts` emits ONE structured log line per authenticated request
 *     (msg `appcheck.observe`) — Cloud Logging turns that into a log-based
 *     metric. That is the authoritative, cross-instance signal. Queries live
 *     in docs/runbooks/appcheck-enforcement-2026-08-05.md.
 *  2. an in-process rolling window feeds `admin.health` so the console can
 *     show the ratio at a glance. PER INSTANCE and best-effort — Cloud Run
 *     runs up to 5 of these; treat it as a smoke signal, not the gate.
 *
 * Deliberately free of firebase-admin (and of any I/O): auth.ts owns the
 * verification, this file owns the arithmetic, and the admin router can
 * import it without dragging a Firebase app init into every router test.
 *
 * PRIVACY: nothing here ever sees a token, a uid, an IP, or a raw
 * user-agent — `clientFamily()` collapses the UA to one of three constants
 * before anything is stored or logged.
 */

/** What happened to the App Check header on one request. */
export type AppCheckOutcome =
  /** Header present and `verifyToken` accepted it. */
  | "verified"
  /** No `X-Firebase-AppCheck` header at all — the 2026-08-04 Android case. */
  | "missing"
  /** Header present but verification threw — a real attestation failure. */
  | "invalid"
  /**
   * Unattested, but served anyway because every procedure in the batch is on
   * the onboarding allowlist (see APPCHECK_ONBOARDING_EXEMPT_PROCEDURES).
   * Its own outcome, not folded into missing/invalid, so the soak numbers stay
   * honest: these requests would NOT be 401'd by enforcement, so counting them
   * as failures would understate readiness — and hiding them entirely would
   * make the exemption invisible.
   */
  | "exempt";

/** Coarse client bucket. Android is ~89% of prod traffic; browser is the rest. */
export type ClientFamily = "android-okhttp" | "browser" | "other";

export const CLIENT_FAMILIES: readonly ClientFamily[] = ["android-okhttp", "browser", "other"];

/**
 * THE greppable message. Everything downstream (log-based metric, runbook
 * queries, alerts) keys on this exact string — changing it breaks the metric,
 * so treat it as a wire constant.
 */
export const APPCHECK_LOG_MSG = "appcheck.observe";

/** Startup banner messages — one of these appears once per instance boot. */
export const APPCHECK_MODE_MSG = {
  enforcing: "app check: ENFORCING",
  soft: "app check: soft (observe only)",
} as const;

export type AppCheckMode = keyof typeof APPCHECK_MODE_MSG;

/**
 * Enforcement is EXPLICIT OPT-IN.
 *
 * The old rule was `process.env.APP_CHECK_ENFORCE !== "false"`, which turned
 * enforcement ON for an unset var, a typo, `"False"`, `"0"`, or any deploy
 * path that dropped the variable — i.e. a config mistake was a full outage.
 * Only the literal `"true"` enforces now; everything else observes.
 */
export function enforcementRequested(raw: string | undefined | null): boolean {
  return raw === "true";
}

export interface ResolvedAppCheckMode {
  mode: AppCheckMode;
  enforcing: boolean;
  /** The raw env value, echoed so a typo is visible in the boot log. */
  rawEnv: string | null;
  /** Local dev: no App Check emulator exists, so enforcement can never engage. */
  emulator: boolean;
}

/**
 * Pure resolver over the environment — the single place that decides whether
 * this process enforces. auth.ts calls it once at module load; admin.health
 * calls it per query so the console reports the live process state.
 */
export function resolveAppCheckMode(env: NodeJS.ProcessEnv = process.env): ResolvedAppCheckMode {
  const rawEnv = env.APP_CHECK_ENFORCE ?? null;
  const emulator = !!env.FIREBASE_AUTH_EMULATOR_HOST;
  const enforcing = enforcementRequested(rawEnv) && !emulator;
  return { mode: enforcing ? "enforcing" : "soft", enforcing, rawEnv, emulator };
}

/**
 * Collapse a user-agent to a client family. Ordered checks, most specific
 * first; add a row here (not at a call site) when a new client ships.
 *
 * - android-okhttp: React Native's fetch on Android is okhttp (`okhttp/4.9.2`).
 * - browser: every real browser sends `Mozilla/...`; so does the Expo web build.
 * - other: curl, uptime probes, iOS/CFNetwork if it ever ships, anything else.
 */
export function clientFamily(userAgent: string | null | undefined): ClientFamily {
  if (!userAgent) return "other";
  const ua = userAgent.toLowerCase();
  if (ua.includes("okhttp")) return "android-okhttp";
  if (ua.includes("mozilla")) return "browser";
  return "other";
}

// ---------------------------------------------------------------------------
// Onboarding exemption — signup can never be blocked by attestation.
// ---------------------------------------------------------------------------

/**
 * THE allowlist: procedures that stay usable without a VERIFIED App Check
 * token even when `APP_CHECK_ENFORCE=true`. One named constant, checked in one
 * place (`isOnboardingExemptPath`) — never a scattered string compare.
 *
 * WHY (prod soak, 2026-08-05): 985 verified / 20 unverified Android requests,
 * and all 20 unverified belonged to ONE real new player's first two minutes
 * (`player.bootstrap`, `season.list`, `player.joinSeason`, `player.me`,
 * `screens.feed`, `items.mine`) — every one of them `missing`, never
 * `invalid`. A fresh install's first Play Integrity attestation can outrun the
 * client's readiness gate, so the opening requests go out with no header at
 * all. Steady-state traffic attests ~100%. Enforcing on that shape would have
 * silently made ACCOUNT CREATION IMPOSSIBLE while every existing player saw
 * nothing wrong — an outage with no complaints and no error spike, which is
 * the worst kind to detect.
 *
 * WHY IT'S SAFE: these three create no value for an attacker.
 *  - `season.list` reads the public season roster — the same list the login
 *    screen shows.
 *  - `player.bootstrap` creates an account profile for a caller who ALREADY
 *    holds a Firebase ID token this server verified.
 *  - `player.joinSeason` enrolls that same already-authenticated player.
 * Skipping attestation here buys a bot nothing it couldn't get by signing up
 * for a Firebase account, which App Check never gated in the first place.
 *
 * WHAT IT DOES NOT RELAX: authentication. A verified Firebase ID token is
 * still required — the exemption only waives the App Check requirement, and
 * only for these paths. Every other procedure still fails closed, and the
 * bootstrap rate limiter still applies.
 *
 * Names verified against apps/game/src/router.ts: the `player` router mounts
 * `bootstrap`/`joinSeason`, and the seasons router mounts at key `season`, so
 * the wire path the client sends is `season.list` (NOT `seasons.list`).
 */
export const APPCHECK_ONBOARDING_EXEMPT_PROCEDURES: readonly string[] = [
  "player.bootstrap",
  "player.joinSeason",
  "season.list",
];

const ONBOARDING_EXEMPT = new Set(APPCHECK_ONBOARDING_EXEMPT_PROCEDURES);

/**
 * Does this request qualify for the onboarding exemption?
 *
 * BATCH SEMANTICS — the safe choice: tRPC packs several procedures into one
 * HTTP request (`/trpc/player.bootstrap,season.list?batch=1`), and the
 * App Check decision is made ONCE for the whole request, before any procedure
 * runs. So:
 *   - an EXEMPT-ONLY batch is exempt (every member is on the allowlist);
 *   - a MIXED batch is NOT exempt (`player.bootstrap,nav.sector` fails closed).
 * The alternative — exempting a batch because one member is on the list —
 * would let any caller smuggle an arbitrary procedure past enforcement by
 * prefixing it with `season.list`. That turns a 3-procedure allowlist into a
 * whole-API bypass, so it is not on the table. The cost of failing a mixed
 * batch closed is that a client which batches signup with gameplay must split
 * the request; the client's onboarding calls already go out on their own.
 *
 * A null/empty path (WS connect, non-tRPC caller) is never exempt: there is no
 * procedure list to check, and a WS connection is long-lived and carries
 * arbitrary subscriptions.
 *
 * Unknown or oddly-encoded procedure names simply aren't in the set, so every
 * ambiguous case fails closed by construction.
 */
export function isOnboardingExemptPath(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const parts = raw.split(",").filter((p) => p.length > 0);
  if (parts.length === 0) return false;
  return parts.every((p) => ONBOARDING_EXEMPT.has(p));
}

/**
 * The tRPC route param is a batch list (`player.me,nav.sector,mail.unreadCount`).
 * Logging it verbatim would explode the cardinality of any metric label, so we
 * keep the FIRST procedure plus the batch size — enough to segment "is it one
 * particular screen that fails to attest" without a combinatorial label space.
 */
export function parseTrpcPath(raw: string | null | undefined): { trpcPath: string | null; trpcBatch: number } {
  if (!raw) return { trpcPath: null, trpcBatch: 0 };
  const parts = raw.split(",").filter((p) => p.length > 0);
  return { trpcPath: parts[0] ?? null, trpcBatch: parts.length };
}

/**
 * The exact field set of the `appcheck.observe` line. Kept as a type so the
 * runbook's log-based-metric label extractors and this code cannot drift:
 * every field here is a `jsonPayload.<name>` a Cloud Logging query can read.
 */
export interface AppCheckObservation {
  /** "verified" | "missing" | "invalid" | "exempt" — the metric's primary label. */
  appCheck: AppCheckOutcome;
  /** Redundant with `appCheck` on purpose: makes the ratio a one-line filter. */
  appCheckVerified: boolean;
  /**
   * Was an `X-Firebase-AppCheck` header present at all? Redundant with
   * `appCheck` EXCEPT on exempt requests, where the outcome label deliberately
   * hides the missing/invalid distinction — this keeps it queryable, so an
   * onboarding path that starts sending *bad* tokens is still visible.
   */
  appCheckHeaderPresent: boolean;
  /** Would this request have been 401'd right now? (false while soft.) */
  appCheckEnforcing: boolean;
  /** "android-okhttp" | "browser" | "other" — the per-family split (G5). */
  clientFamily: ClientFamily;
  /** "http" | "ws" — WS logs once per connection, HTTP once per batch. */
  transport: "http" | "ws";
  /** First procedure of the batch, or null on a WS connect. */
  trpcPath: string | null;
  /** Batch size (0 on WS connect). */
  trpcBatch: number;
  /**
   * Declared client VERSION from `x-bbs-client` (#497) — e.g. "2.11.0"; null
   * when the header is absent (every build before 2.11) or malformed. The
   * build sha is deliberately NOT here: version is a low-cardinality label,
   * the sha is not. The full label lives on game_log.client.
   */
  clientVersion: string | null;
}

// ---------------------------------------------------------------------------
// In-process rolling window (admin.health only — NOT the go/no-go signal).
// ---------------------------------------------------------------------------

/** 12 × 5-minute buckets = a 1-hour window, matching the runbook's query. */
const BUCKET_MS = 5 * 60 * 1000;
const BUCKET_COUNT = 12;
export const APPCHECK_WINDOW_MINUTES = (BUCKET_MS * BUCKET_COUNT) / 60_000;

interface FamilyTally {
  total: number;
  verified: number;
  missing: number;
  invalid: number;
  /** Served unattested via the onboarding allowlist — see the ratio note below. */
  exempt: number;
}

interface Bucket {
  /** Which 5-minute epoch this slot currently holds (-1 = never used). */
  epoch: number;
  byFamily: Record<ClientFamily, FamilyTally>;
}

function emptyTally(): FamilyTally {
  return { total: 0, verified: 0, missing: 0, invalid: 0, exempt: 0 };
}

function emptyBucket(): Bucket {
  return {
    epoch: -1,
    byFamily: { "android-okhttp": emptyTally(), browser: emptyTally(), other: emptyTally() },
  };
}

// Fixed-size ring — allocation-free after boot, so the hot path costs three
// integer increments and nothing else.
const ring: Bucket[] = Array.from({ length: BUCKET_COUNT }, emptyBucket);

function slotFor(epoch: number): Bucket {
  const slot = ring[epoch % BUCKET_COUNT]!;
  if (slot.epoch !== epoch) {
    slot.epoch = epoch;
    for (const family of CLIENT_FAMILIES) slot.byFamily[family] = emptyTally();
  }
  return slot;
}

/** Count one authenticated request. Called once per `appcheck.observe` line. */
export function recordAppCheckObservation(family: ClientFamily, outcome: AppCheckOutcome, now: number = Date.now()): void {
  const tally = slotFor(Math.floor(now / BUCKET_MS)).byFamily[family];
  tally.total += 1;
  tally[outcome] += 1;
}

export interface AppCheckFamilySummary extends FamilyTally {
  family: ClientFamily;
  /** null when the family saw no gated traffic — a 0/0 ratio is not "0% verified". */
  verifiedRatio: number | null;
}

export interface AppCheckSummary {
  mode: AppCheckMode;
  windowMinutes: number;
  total: number;
  verified: number;
  missing: number;
  invalid: number;
  exempt: number;
  verifiedRatio: number | null;
  byFamily: AppCheckFamilySummary[];
}

/**
 * The G5 question is "what fraction of requests that enforcement COULD 401 is
 * attested?" — so onboarding-exempt requests leave the denominator entirely.
 * They cannot be 401'd, and leaving them in would let a signup burst drag the
 * go/no-go number down for a reason that has nothing to do with attestation
 * health. They stay counted in `total`/`exempt` so the exemption's usage is
 * visible rather than laundered away.
 */
function ratio(verified: number, total: number, exempt = 0): number | null {
  const gated = total - exempt;
  return gated <= 0 ? null : Math.round((verified / gated) * 10_000) / 10_000;
}

/** Sum the live window. Buckets older than the window are skipped, not cleared. */
export function appCheckWindowSummary(now: number = Date.now(), env: NodeJS.ProcessEnv = process.env): AppCheckSummary {
  const currentEpoch = Math.floor(now / BUCKET_MS);
  const oldest = currentEpoch - (BUCKET_COUNT - 1);
  const totals: Record<ClientFamily, FamilyTally> = {
    "android-okhttp": emptyTally(),
    browser: emptyTally(),
    other: emptyTally(),
  };
  for (const bucket of ring) {
    if (bucket.epoch < oldest || bucket.epoch > currentEpoch) continue;
    for (const family of CLIENT_FAMILIES) {
      const src = bucket.byFamily[family];
      const dst = totals[family];
      dst.total += src.total;
      dst.verified += src.verified;
      dst.missing += src.missing;
      dst.invalid += src.invalid;
      dst.exempt += src.exempt;
    }
  }
  const byFamily = CLIENT_FAMILIES.map((family) => ({
    family,
    ...totals[family],
    verifiedRatio: ratio(totals[family].verified, totals[family].total, totals[family].exempt),
  }));
  const total = byFamily.reduce((n, f) => n + f.total, 0);
  const verified = byFamily.reduce((n, f) => n + f.verified, 0);
  const exempt = byFamily.reduce((n, f) => n + f.exempt, 0);
  return {
    mode: resolveAppCheckMode(env).mode,
    windowMinutes: APPCHECK_WINDOW_MINUTES,
    total,
    verified,
    missing: byFamily.reduce((n, f) => n + f.missing, 0),
    invalid: byFamily.reduce((n, f) => n + f.invalid, 0),
    exempt,
    verifiedRatio: ratio(verified, total, exempt),
    byFamily,
  };
}

/** Test seam — drops the window so suites don't leak counts into each other. */
export function resetAppCheckWindow(): void {
  for (let i = 0; i < ring.length; i += 1) ring[i] = emptyBucket();
}
