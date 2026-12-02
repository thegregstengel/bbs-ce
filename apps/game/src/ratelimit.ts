/**
 * API rate limiting — the amplifier fix from the 2026-08-04 security review
 * (code A20 / infra F-03, F-03a). Before this, every procedure was callable at
 * line speed: what turned "an expensive query" into "an outage" and what made
 * the economy races practical at scale.
 *
 * Shape of the answer (owner-approved, 2026-08-04):
 *   - App level, not infra. Cloud Armor sits in front of a load balancer we
 *     don't have; this rides in the process that owns the connection pool.
 *   - Buckets are keyed per AUTHENTICATED UID first, per client IP only when
 *     there is no bearer token. Mobile carriers NAT thousands of players onto
 *     one address — an IP-only limiter would punish them for each other.
 *   - GENEROUS. A human clicking as fast as they can is ~5 req/s, and the
 *     client BATCHES (one HTTP POST carries a whole screen's procedures), so
 *     real play sits an order of magnitude under the default ceiling. These
 *     numbers exist to stop scripts, never players.
 *   - TIGHTER buckets for the procedures that cost real work (galaxy BFS,
 *     scanner sweeps, handle search, screen composites) — separate counters,
 *     so burning the expensive bucket never blocks ordinary play.
 *
 * The uid used for keying is read from the JWT **without verifying it**. That
 * is deliberate and safe: forging a `sub` only buys a fresh *counter*, and the
 * request behind it still dies at the real auth middleware before touching the
 * DB. Verifying twice would cost more than the limiter saves.
 *
 * THE ONE PLACE THAT REASONING DOES NOT HOLD is built-in accounts
 * (AUTH_MODE=local): `auth.signIn` and its siblings are public, so there is no
 * auth middleware for a forged request to die at, and each one costs half a
 * second of password hashing. Those procedures get their own buckets, keyed on
 * the client ADDRESS and nothing else — the second half of this file. On the
 * hosted game (AUTH_MODE unset) that half is never registered and everything
 * above is exactly as it was.
 */
import { isIPv4, isIPv6 } from "node:net";
import type { FastifyInstance, FastifyRequest } from "fastify";
import rateLimit from "@fastify/rate-limit";
import { isSelfHosted } from "@bbs/jobs";
import { resolveAuthMode } from "./auth/verifier.js";

/** Every bucket shares one window; only the ceilings differ. */
export const RATE_LIMIT_WINDOW_MS = 60_000;

/**
 * Requests per uid (or per IP when unauthenticated) per minute.
 *
 * Sizing notes — these are deliberately loose:
 *   default    240/min = 4 req/s SUSTAINED, per account, on top of batching.
 *               The busiest real screen loads ~6 batched requests; a frantic
 *               player polls maybe 30/min. Nothing legitimate gets near this.
 *   expensive   60/min = 1 req/s of galaxy BFS / scanner sweep / handle
 *               search / screen composite. Its own counter, so a player who
 *               spams the map cannot lock themselves out of trading.
 *   ping        30/min per IP — the unauthenticated liveness probe. The
 *               deploy smoke test makes exactly one call per deploy.
 *   probe       30/min per IP — /ready and any other non-tRPC route. /ready
 *               costs a real Postgres round trip on the pool the game shares,
 *               so it is IN the limit; only /health (Cloud Run's own probe,
 *               which touches nothing) is exempt.
 *   connect     60/min per IP — WebSocket upgrades. One socket per client
 *               multiplexes every subscription, so this is pure churn budget.
 *   report      30/min per IP — POST /csp-report, the browser's CSP violation
 *               sink for play. (#499). Its own counter so a noisy page can't
 *               eat /ready's budget; the ceiling doubles as the log-volume cap.
 *
 * Overridable per bucket without a code change via RATE_LIMIT_<BUCKET>
 * (e.g. RATE_LIMIT_EXPENSIVE=120); set RATE_LIMIT_ENABLED=false to switch the
 * whole plugin off. Read once at boot — Cloud Run restarts to pick up env.
 */
export const RATE_LIMITS = {
  default: 240,
  expensive: 60,
  ping: 30,
  probe: 30,
  connect: 60,
  report: 30,
} as const;

export type RateBucket = keyof typeof RATE_LIMITS;

/**
 * Procedures that do materially more work than a keyed row read: a galaxy
 * BFS, a multi-hop scanner sweep, an `ilike` roster scan, or a composite that
 * fans out to a dozen queries. `screens.*` matches by prefix — every screen
 * composite belongs here by construction.
 */
export const EXPENSIVE_PROCEDURES: ReadonlySet<string> = new Set([
  "nav.warpPreview",
  "nav.scanner",
  // The chart page = the same sweep plus a 2,000-row keyset page (3.0 E11).
  "nav.chart",
  // A 4-ring sector BFS plus every port's stock in reach (#427 first-run card).
  "trade.routeHint",
  "player.search",
  "utilities.search",
  // Not expensive to SERVE — expensive to get wrong. Every accepted call
  // writes a row every player in the galaxy reads, and every rejected call
  // still costs a config load and a cycle-count query. The real ceilings are
  // the fee and the once-per-cycle rule; this is the cheap outer bound on
  // hammering the rejection path.
  "feed.postAnnouncement",
  "feed.reportAnnouncement",
  // Two keyed writes — trivial to SERVE, and an amplifier to leave loose:
  // every accepted toggle pg_notifies a counts delta that fans out to every
  // live subscriber in the galaxy. 60/min is one tap per second sustained,
  // an order of magnitude above real chip-tapping, and it burns the
  // expensive counter rather than the one ordinary play runs on.
  "feed.toggleReaction",
]);

/** The path Cloud Run's own health check hits — must never 429 an instance out of rotation. */
export const HEALTH_PATH = "/health";

/** The CSP violation sink (cspreport.ts) — billed to its own `report` bucket. */
export const CSP_REPORT_PATH = "/csp-report";

/** `req.url` carries the query string; buckets key off the path alone. */
export function pathOf(url: string): string {
  const q = url.indexOf("?");
  return q === -1 ? url : url.slice(0, q);
}

/**
 * Which infrastructure writes the trailing X-Forwarded-For entries — i.e. how
 * much of the header we may believe. Everything to the LEFT of what our own
 * infrastructure wrote is attacker-controlled.
 *
 *  - `gfe` (default; Cloud Run): Google's front end APPENDS to whatever the
 *    caller supplied, so the header reads
 *    `<client-supplied…>, <real client IP>, <load balancer IP>`. The real
 *    address is second-from-last.
 *  - `proxy` (the single-VM box — docs/planning/single-vm-hosting-plan): our
 *    own reverse proxy is the only hop, and deploy/box/stack/Caddyfile
 *    OVERWRITES the header with the TCP peer. The real address is the LAST
 *    entry, and the only one.
 *
 * The two shapes are not interchangeable: reading a `gfe` header as `proxy`
 * returns the load balancer (every anonymous caller shares one bucket), and
 * reading a two-entry `proxy` header as `gfe` returns a value the caller
 * typed. Hence an explicit switch rather than a guess from the entry count.
 */
export type ClientIpSource = "gfe" | "proxy";

/**
 * Explicit opt-in, same rule as APP_CHECK_ENFORCE: only the literal string
 * `proxy` switches shape. Unset or typoed = the Cloud Run shape, so nothing
 * changes for a service that never sets it.
 */
export function resolveClientIpSource(env: NodeJS.ProcessEnv = process.env): ClientIpSource {
  return env.CLIENT_IP_SOURCE === "proxy" ? "proxy" : "gfe";
}

/**
 * The real client address behind our front door (see ClientIpSource).
 *
 * We deliberately do NOT set Fastify's `trustProxy` for this — its numeric
 * hop count would have to be retuned the day a load balancer joins the path,
 * and a wrong value silently collapses every player onto one bucket.
 */
export function clientIpOf(
  req: { headers: Record<string, unknown>; ip?: string },
  source: ClientIpSource = "gfe",
): string {
  const raw = req.headers["x-forwarded-for"];
  const header = Array.isArray(raw) ? raw.join(",") : typeof raw === "string" ? raw : "";
  const parts = header
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (source === "proxy") {
    if (parts.length >= 1) return parts[parts.length - 1]!;
    return req.ip ?? "unknown";
  }
  if (parts.length >= 2) return parts[parts.length - 2]!;
  if (parts.length === 1) return parts[0]!;
  return req.ip ?? "unknown";
}

/**
 * Firebase uid straight off the bearer token, WITHOUT verification — see the
 * file header for why that is the right trade here. Returns null for anything
 * that is not a well-formed three-part JWT carrying a string subject.
 */
export function unverifiedUidOf(authorization: string | undefined): string | null {
  if (!authorization || !authorization.startsWith("Bearer ")) return null;
  const parts = authorization.slice(7).split(".");
  if (parts.length !== 3) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
    const sub = typeof claims.sub === "string" ? claims.sub : typeof claims.user_id === "string" ? claims.user_id : null;
    return sub && sub.length > 0 && sub.length <= 128 ? sub : null;
  } catch {
    return null;
  }
}

/**
 * Which ceiling applies. tRPC batches ride one path segment
 * (`/trpc/nav.warpPreview,trade.quote`), so a batch containing ANY expensive
 * procedure is billed to the expensive bucket — the cheapest correct rule,
 * and it can't be gamed by padding a batch.
 *
 * The procedure list is read the way tRPC will read it: Fastify percent-decodes
 * the `/trpc/:path` parameter and tRPC decodes it once more, so
 * `/trpc/nav%2EwarpPreview` RUNS `nav.warpPreview`. Classifying the raw text
 * billed that call to `default` (240/min) instead of `expensive` (60/min), and
 * `/trpc/pi%6Eg` escaped the `ping` bucket — a spelling, not a bypass, but a
 * way to four times the intended budget. Found 2026-11-13.
 */
export function bucketFor(url: string): RateBucket {
  const path = pathOf(url);
  if (path === "/trpc" || path === "/trpc/") return "connect"; // WS upgrade
  if (path === CSP_REPORT_PATH) return "report";
  if (!path.startsWith("/trpc/")) return "probe"; // /ready and anything else non-tRPC
  const procedures = decodeUntilStable(path.slice("/trpc/".length)).split(",").filter(Boolean);
  if (procedures.length === 0) return "connect";
  if (procedures.every((p) => p === "ping")) return "ping";
  if (procedures.some((p) => p.startsWith("screens.") || EXPENSIVE_PROCEDURES.has(p))) return "expensive";
  return "default";
}

/** Bucket ceilings after RATE_LIMIT_<BUCKET> overrides — resolved once, at boot. */
export function resolveLimits(env: NodeJS.ProcessEnv = process.env): Record<RateBucket, number> {
  const out = { ...RATE_LIMITS } as Record<RateBucket, number>;
  for (const bucket of Object.keys(RATE_LIMITS) as RateBucket[]) {
    const raw = env[`RATE_LIMIT_${bucket.toUpperCase()}`];
    const n = raw === undefined ? NaN : Number(raw);
    if (Number.isFinite(n) && n > 0) out[bucket] = Math.floor(n);
  }
  return out;
}

/**
 * Register the limiter. Call AFTER cors and BEFORE the tRPC plugin — child
 * scopes inherit hooks at register time, so a late registration never reaches
 * the tRPC routes.
 */
export async function registerRateLimit(app: FastifyInstance): Promise<void> {
  if (process.env.RATE_LIMIT_ENABLED === "false") {
    app.log.warn("rate limiting DISABLED via RATE_LIMIT_ENABLED=false");
    return;
  }
  const limits = resolveLimits();
  const ipSource = resolveClientIpSource();
  await app.register(rateLimit, {
    global: true,
    timeWindow: RATE_LIMIT_WINDOW_MS,
    // One LRU slot per (subject, bucket). Sized for a busy season plus the
    // forged-subject noise the unverified-uid keying admits by design.
    cache: 20_000,
    // Cloud Run's liveness probe only — /ready is NOT here on purpose: it
    // costs a Postgres round trip, which is exactly what needs a ceiling.
    allowList: (req: FastifyRequest) => pathOf(req.url) === HEALTH_PATH,
    keyGenerator: (req: FastifyRequest) => {
      const auth = req.headers.authorization;
      const subject = unverifiedUidOf(Array.isArray(auth) ? auth[0] : auth) ?? `ip:${clientIpOf(req, ipSource)}`;
      // The bucket is part of the KEY, not just the ceiling — that is what
      // makes the expensive bucket a separate counter instead of a stricter
      // reading of the shared one.
      return `${subject}|${bucketFor(req.url)}`;
    },
    max: (req: FastifyRequest) => limits[bucketFor(req.url)],
    errorResponseBuilder: (_req, context) => ({
      statusCode: 429,
      error: "Too Many Requests",
      message: `Easy, captain — you're sending requests faster than the relay can carry them (limit ${context.max} per minute). Try again in ${context.after}.`,
    }),
  });
  app.log.info({ limits, ipSource }, "rate limiting enabled");
  // Built-in accounts, and any self-hosted BBS (whose `setup.claim` is in the
  // table whatever its auth mode). On the hosted game — AUTH_MODE and
  // SELF_HOSTED both unset — nothing below is registered.
  if (resolveAuthMode() === "local" || isSelfHosted()) registerAuthRateLimit(app, { ipSource });
}

// ===========================================================================
// THE `auth` BUCKETS — built-in accounts (AUTH_MODE=local) only.
//
// What is different from the buckets above, and why:
//
//   KEYED ON THE CLIENT ADDRESS, NEVER ON THE BEARER. The limiter above keys
//   on the bearer token's `sub` without verifying it; for a public procedure
//   that would hand a fresh counter to anyone who sends a made-up token with a
//   new `sub` each time. Here the Authorization header is not looked at.
//
//   AN IPv6 CLIENT IS ITS /64. One home connection or one rented server is
//   routinely given a whole /64 (2^64 addresses); keyed on the full address,
//   one machine would have as many counters as it liked.
//
//   COUNTED PER PROCEDURE, NOT PER REQUEST. A tRPC batch is one HTTP request
//   carrying many calls. A batch of 64 sign-ins costs 64, and a request that
//   would go over the limit is refused whole — before the body is read.
//
//   THE PATH IS READ THE WAY tRPC WILL READ IT. Fastify percent-decodes the
//   `/trpc/:path` parameter and tRPC decodes it once more, so
//   `/trpc/auth%2EsignIn` and `/trpc/auth%252EsignIn` both run `auth.signIn`.
//   `authCallsIn` decodes until nothing changes before it looks for names, so
//   no spelling reaches a procedure without being counted (a test drives the
//   real tRPC plugin with each spelling to hold that).
//
// TWO COUNTERS PER ADDRESS:
//
//   auth         10 / min — signUp, signIn, changePassword, redeemResetCode:
//                the calls that hash a password or test a secret. One address
//                can make the server spend at most ~5 s of one core per minute
//                on hashing (10 × ~0.5 s; several times that on a small ARM
//                board, where 10 is still under one core), and can try at most
//                10 passwords a minute across ALL accounts — per-account
//                lockout (auth/lockout.ts) is far tighter for any single one.
//                A real player signs in once per device every 60 days; a
//                household behind one address mistyping at the same moment
//                still fits. A LAN party all signing up in the same minute
//                through one public address may hit it: wait a minute, or
//                raise RATE_LIMIT_AUTH.
//   authRefresh  60 / min — refresh. No hashing (one indexed UPDATE), and the
//                token is 256 random bits, so there is nothing to guess; but
//                the web client refreshes on every page load, so several
//                players behind one address need room. Its own counter, so
//                reloading the page can never eat the sign-in budget.
//
// `auth.methods` and `auth.signOut` are not here: neither hashes, and they
// stay in the default bucket like any other cheap call.
//
// WHAT THIS RELIES ON: the address. `clientIpOf` believes X-Forwarded-For the
// way CLIENT_IP_SOURCE says to. A self-hosted game MUST sit behind a proxy
// that overwrites that header, with CLIENT_IP_SOURCE=proxy, and must not be
// reachable except through that proxy — otherwise a caller can type its own
// "address". Boot warns when the setting is not `proxy`.
//
// These are deliberately NOT entries in RATE_LIMITS: that table is the hosted
// game's, and its contents and boot log line stay byte-for-byte the same.
// ===========================================================================

/** Per client address, per minute. Override with RATE_LIMIT_AUTH / RATE_LIMIT_AUTH_REFRESH. */
export const AUTH_RATE_LIMITS = {
  auth: 10,
  authRefresh: 60,
} as const;

export type AuthRateBucket = keyof typeof AUTH_RATE_LIMITS;

const AUTH_RATE_LIMIT_ENV: Record<AuthRateBucket, string> = {
  auth: "RATE_LIMIT_AUTH",
  authRefresh: "RATE_LIMIT_AUTH_REFRESH",
};

/**
 * Which address-keyed counter each built-in-account procedure is billed to.
 * `__tests__/auth-ratelimit.test.ts` walks the router and fails if an `auth.*`
 * mutation is in neither this table nor AUTH_PROCEDURES_NOT_ADDRESS_LIMITED.
 */
export const AUTH_PROCEDURE_BUCKETS: Readonly<Record<string, AuthRateBucket>> = {
  "auth.signUp": "auth",
  "auth.signIn": "auth",
  "auth.changePassword": "auth",
  "auth.redeemResetCode": "auth",
  "auth.refresh": "authRefresh",
};

/**
 * The same, for a self-hosted BBS's `setup.*` router (routers/setup.ts). The
 * first-owner claim tests a secret (the setup code) and then hashes a
 * password, exactly like the calls above, so it spends from the same `auth`
 * counter. `__tests__/setup-ratelimit.test.ts` walks that router and fails if
 * a `setup.*` mutation is in neither this table nor
 * SETUP_PROCEDURES_NOT_ADDRESS_LIMITED.
 */
export const SETUP_PROCEDURE_BUCKETS: Readonly<Record<string, AuthRateBucket>> = {
  "setup.claim": "auth",
};

/** `setup.*` mutations deliberately left in the default bucket — none today. */
export const SETUP_PROCEDURES_NOT_ADDRESS_LIMITED: ReadonlySet<string> = new Set([]);

/** Every address-limited procedure, whichever router it is on — what `authCallsIn` looks names up in. */
const ADDRESS_LIMITED_PROCEDURES: Readonly<Record<string, AuthRateBucket>> = {
  ...AUTH_PROCEDURE_BUCKETS,
  ...SETUP_PROCEDURE_BUCKETS,
};

/** `auth.*` mutations deliberately left in the default bucket, each with its reason. */
export const AUTH_PROCEDURES_NOT_ADDRESS_LIMITED: ReadonlySet<string> = new Set([
  // One conditional UPDATE, no hashing, and it can only end the caller's own session.
  "auth.signOut",
]);

/** The auth ceilings after their env overrides — the same rule as resolveLimits. */
export function resolveAuthLimits(env: NodeJS.ProcessEnv = process.env): Record<AuthRateBucket, number> {
  const out = { ...AUTH_RATE_LIMITS } as Record<AuthRateBucket, number>;
  for (const bucket of Object.keys(AUTH_RATE_LIMITS) as AuthRateBucket[]) {
    const raw = env[AUTH_RATE_LIMIT_ENV[bucket]];
    const n = raw === undefined ? NaN : Number(raw);
    if (Number.isFinite(n) && n > 0) out[bucket] = Math.floor(n);
  }
  return out;
}

/** Decoding rounds tried before giving up; real paths settle in one or two. */
const MAX_DECODE_ROUNDS = 8;

/**
 * Percent-decode until nothing changes (bounded), so a procedure name is read
 * however many times it was encoded. Shared by the hosted classifier
 * (`bucketFor`) and the auth counters (`authCallsIn`).
 */
export function decodeUntilStable(text: string): string {
  let current = text;
  for (let round = 0; round < MAX_DECODE_ROUNDS; round++) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      break; // not decodable any further — tRPC stops here too
    }
    if (decoded === current) break;
    current = decoded;
  }
  return current;
}

/**
 * How many address-limited auth calls a request carries, per counter — or
 * null when it carries none. `pathParam` is the route's `:path` parameter (a
 * comma-separated batch list), as Fastify hands it over.
 *
 * It errs towards counting: every name that tRPC could resolve from this
 * parameter is counted, and so are a few it could not (a comma that only
 * appears after a third decoding, a list sent without `?batch=1`). Counting
 * too much costs a caller with an odd URL part of its budget; counting too
 * little would be a way around the limit.
 */
export function authCallsIn(pathParam: unknown): Record<AuthRateBucket, number> | null {
  if (typeof pathParam !== "string") return null;
  const path = decodeUntilStable(pathParam);
  const calls: Record<AuthRateBucket, number> = { auth: 0, authRefresh: 0 };
  let any = false;
  for (const procedure of path.split(",")) {
    // Own keys only: `constructor` and friends are not procedures.
    if (!Object.hasOwn(ADDRESS_LIMITED_PROCEDURES, procedure)) continue;
    calls[ADDRESS_LIMITED_PROCEDURES[procedure]!] += 1;
    any = true;
  }
  return any ? calls : null;
}

/** The eight 16-bit groups of an IPv6 address that `isIPv6` has already accepted. */
function ipv6Groups(address: string): number[] {
  let text = address;
  // A dotted IPv4 tail (`::ffff:203.0.113.7`) stands for the last two groups.
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    const [a = 0, b = 0, c = 0, d = 0] = tail.split(".").map(Number);
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  // `::` stands for however many zero groups are missing.
  const [head = "", rest] = text.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = rest === undefined || rest === "" ? [] : rest.split(":");
  const zeros = rest === undefined ? 0 : 8 - left.length - right.length;
  return [...left, ...Array<string>(zeros).fill("0"), ...right].map((group) => parseInt(group, 16));
}

/**
 * The counter key for a client address:
 *   - IPv4                → the address;
 *   - IPv4-mapped IPv6    → the IPv4 address (the same client, seen through a
 *                           dual-stack socket);
 *   - any other IPv6      → its /64;
 *   - anything else       → "unknown", ONE shared counter. A value that is not
 *                           an address did not come from a network stack, so
 *                           whoever sends such values shares one budget.
 */
export function addressRateKey(address: string): string {
  const bare = address.trim().replace(/%.*$/, ""); // drop an IPv6 zone id (fe80::1%eth0)
  if (isIPv4(bare)) return bare;
  if (!isIPv6(bare)) return "unknown";
  const groups = ipv6Groups(bare);
  if (groups.length !== 8 || groups.some((group) => !Number.isInteger(group))) return "unknown";
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`;
  }
  return `${[g0, g1, g2, g3].map((group) => group.toString(16)).join(":")}::/64`;
}

export type WindowVerdict = { allowed: true } | { allowed: false; retryAfterMs: number };

export interface WindowCounter {
  /**
   * Spend `cost` from `key`'s budget of `limit` per window. All or nothing: a
   * request that would go over is refused and spends nothing.
   */
  take(key: string, cost: number, limit: number, nowMs: number): WindowVerdict;
  /** Keys held — for tests. */
  size(): number;
}

/**
 * A fixed-window counter: the window opens at a key's first request and
 * closes `windowMs` later — the same behaviour as the limiter above. In
 * memory, in this process (the self-hosted game is one process).
 *
 * Memory is bounded: at most `maxKeys` windows are held. When the table is
 * full, closed windows are swept out; if it is STILL full, a new key is
 * refused. That only happens when more than `maxKeys` distinct addresses have
 * called an auth procedure within one minute — a flood — and refusing
 * newcomers for the rest of the minute is the safe answer to one.
 */
export function createWindowCounter(windowMs: number = RATE_LIMIT_WINDOW_MS, maxKeys = 20_000): WindowCounter {
  const windows = new Map<string, { spent: number; closesAt: number }>();
  return {
    take(key, cost, limit, nowMs) {
      let window = windows.get(key);
      if (window && window.closesAt <= nowMs) {
        windows.delete(key);
        window = undefined;
      }
      if (!window) {
        if (windows.size >= maxKeys) {
          for (const [k, w] of windows) if (w.closesAt <= nowMs) windows.delete(k);
          if (windows.size >= maxKeys) return { allowed: false, retryAfterMs: windowMs };
        }
        window = { spent: 0, closesAt: nowMs + windowMs };
        windows.set(key, window);
      }
      if (window.spent + cost > limit) return { allowed: false, retryAfterMs: window.closesAt - nowMs };
      window.spent += cost;
      return { allowed: true };
    },
    size: () => windows.size,
  };
}

/**
 * Register the address-keyed auth buckets: one onRequest hook, so a refused
 * request is turned away before its body is read. Called by registerRateLimit
 * in local mode only, and so — like it — before the tRPC plugin.
 */
export function registerAuthRateLimit(
  app: FastifyInstance,
  opts: { ipSource: ClientIpSource; env?: NodeJS.ProcessEnv; now?: () => number }
): void {
  const limits = resolveAuthLimits(opts.env);
  const now = opts.now ?? Date.now;
  const counter = createWindowCounter();
  const buckets = Object.keys(AUTH_RATE_LIMITS) as AuthRateBucket[];

  app.addHook("onRequest", async (req, reply) => {
    const calls = authCallsIn((req.params as { path?: unknown } | undefined)?.path);
    if (!calls) return;
    // The address and nothing else. The Authorization header is not read.
    const address = addressRateKey(clientIpOf(req, opts.ipSource));
    for (const bucket of buckets) {
      if (calls[bucket] === 0) continue;
      const verdict = counter.take(`${address}|${bucket}`, calls[bucket], limits[bucket], now());
      if (verdict.allowed) continue;
      const seconds = Math.max(1, Math.ceil(verdict.retryAfterMs / 1000));
      return reply
        .code(429)
        .header("retry-after", String(seconds))
        .send({
          statusCode: 429,
          error: "Too Many Requests",
          message: `Too many sign-in attempts from your network (limit ${limits[bucket]} per minute). Try again in ${seconds} seconds.`,
        });
    }
  });

  app.log.info({ authLimits: limits, ipSource: opts.ipSource }, "auth rate limiting enabled (per client address)");
  if (opts.ipSource !== "proxy") {
    app.log.warn(
      { ipSource: opts.ipSource },
      "CLIENT_IP_SOURCE is not 'proxy': the sign-in rate limit is reading X-Forwarded-For the way Google's front end writes it. " +
        "On a self-hosted server put the game behind a proxy that overwrites X-Forwarded-For and set CLIENT_IP_SOURCE=proxy, " +
        "or a caller can choose the address it is counted under."
    );
  }
}
