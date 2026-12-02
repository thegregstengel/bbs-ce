/**
 * The address-keyed `auth` rate buckets (built-in accounts, AUTH_MODE=local) —
 * the HTTP edge, no database. In the style of ratelimit.test.ts, with one
 * difference: the routes here are served by the REAL tRPC Fastify plugin (over
 * a stand-in router), because the thing under test is that the limiter reads a
 * request's path exactly the way tRPC will — batches, percent-encoding and all.
 *
 * Two promises are held here:
 *   1. In local mode, sign-in and its siblings are limited per client ADDRESS,
 *      whatever the bearer token says, and per PROCEDURE, however they are
 *      batched or spelled.
 *   2. With AUTH_MODE unset (the hosted game) none of that exists: the same
 *      buckets, the same keys, the same log line as before.
 */
import { afterEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { fastifyTRPCPlugin } from "@trpc/server/adapters/fastify";
import { publicProcedure, router } from "@bbs/contracts";
import {
  AUTH_PROCEDURES_NOT_ADDRESS_LIMITED,
  AUTH_PROCEDURE_BUCKETS,
  AUTH_RATE_LIMITS,
  RATE_LIMITS,
  addressRateKey,
  authCallsIn,
  bucketFor,
  createWindowCounter,
  registerRateLimit,
  resolveAuthLimits,
  resolveLimits,
} from "../ratelimit.js";
import { authRouter } from "../routers/auth.js";
import { MAX_BATCH_SIZE } from "../transport.js";

/** An unsigned JWT carrying just a subject — what the DEFAULT bucket's keyer reads. */
function fakeToken(sub: string): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "RS256" })}.${b64({ sub })}.signature-not-checked`;
}

/** How many times each stand-in procedure actually ran. */
const ran: Record<string, number> = {};
const counted = (name: string) =>
  publicProcedure.mutation(() => {
    ran[name] = (ran[name] ?? 0) + 1;
    return { ok: true };
  });

/** Same paths as the real router; the bodies only count their calls. */
const standInRouter = router({
  auth: router({
    methods: publicProcedure.query(() => ({ mode: "local" })),
    signUp: counted("auth.signUp"),
    signIn: counted("auth.signIn"),
    refresh: counted("auth.refresh"),
    signOut: counted("auth.signOut"),
    changePassword: counted("auth.changePassword"),
    redeemResetCode: counted("auth.redeemResetCode"),
  }),
  player: router({ me: publicProcedure.query(() => ({})) }),
});

const logged: Array<{ level: number; msg: string } & Record<string, unknown>> = [];

/** Boot a throwaway server under a given env: the real limiter, then the real tRPC plugin. */
async function buildApp(env: Record<string, string>): Promise<FastifyInstance> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    const app = Fastify({
      logger: { level: "info", stream: { write: (line: string) => void logged.push(JSON.parse(line)) } },
      maxParamLength: 5000,
    });
    await registerRateLimit(app);
    await app.register(fastifyTRPCPlugin, {
      prefix: "/trpc",
      trpcOptions: { router: standInRouter, createContext: () => ({}) as never, allowMethodOverride: true, maxBatchSize: MAX_BATCH_SIZE },
    });
    await app.ready();
    return app;
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

let app: FastifyInstance | null = null;
afterEach(async () => {
  await app?.close();
  app = null;
  for (const k of Object.keys(ran)) delete ran[k];
  logged.length = 0;
});

/** Google's front end shape (the default CLIENT_IP_SOURCE): `<client>, <load balancer>`. */
const from = (ip: string) => ({ "x-forwarded-for": `${ip}, 10.0.0.1` });

/** POST one tRPC path (a single call, or a batch when `batch` is the number of calls). */
function post(path: string, headers: Record<string, string> = {}, batch?: number) {
  const body = batch === undefined ? "{}" : JSON.stringify(Object.fromEntries(Array.from({ length: batch }, (_, i) => [i, null])));
  return app!.inject({
    method: "POST",
    url: `/trpc/${path}${batch === undefined ? "" : "?batch=1"}`,
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

describe("what the limiter reads from a path", () => {
  it("counts the address-limited auth procedures, per counter", () => {
    expect(authCallsIn("auth.signIn")).toEqual({ auth: 1, authRefresh: 0 });
    expect(authCallsIn("auth.refresh")).toEqual({ auth: 0, authRefresh: 1 });
    expect(authCallsIn("auth.signIn,auth.signUp,player.me,auth.refresh,auth.changePassword,auth.redeemResetCode")).toEqual({
      auth: 4,
      authRefresh: 1,
    });
  });

  it("is null for everything else — including auth.methods and auth.signOut, which stay where they were", () => {
    for (const path of ["player.me", "auth.methods", "auth.signOut", "auth.methods,auth.signOut,ping", "", "auth.signin", "constructor", "__proto__"]) {
      expect(authCallsIn(path)).toBeNull();
    }
    expect(authCallsIn(undefined)).toBeNull();
    expect(authCallsIn(["auth.signIn"])).toBeNull();
  });

  it("sees through percent-encoding, at any depth, for names and for the commas between them", () => {
    expect(authCallsIn("auth%2EsignIn")).toEqual({ auth: 1, authRefresh: 0 });
    expect(authCallsIn("auth%252EsignIn")).toEqual({ auth: 1, authRefresh: 0 });
    expect(authCallsIn("%61uth.sign%49n")).toEqual({ auth: 1, authRefresh: 0 });
    expect(authCallsIn("auth.signIn%2Cauth.signIn")).toEqual({ auth: 2, authRefresh: 0 });
    expect(authCallsIn("auth.signIn%252Cauth.signIn%252Cauth.refresh")).toEqual({ auth: 2, authRefresh: 1 });
  });

  it("stops decoding at a malformed escape and counts what it has", () => {
    expect(authCallsIn("auth.signIn,%E0%A4%A")).toEqual({ auth: 1, authRefresh: 0 });
    expect(authCallsIn("%zz")).toBeNull();
  });

  it("EVERY auth.* mutation in the real router is either address-limited or deliberately exempt", () => {
    const procedures = authRouter._def.procedures as unknown as Record<string, { _def: { type: string } }>;
    const mutations = Object.entries(procedures)
      .filter(([, p]) => p._def.type === "mutation")
      .map(([name]) => `auth.${name}`)
      .sort();
    expect(mutations.length).toBeGreaterThanOrEqual(6);
    const undecided = mutations.filter((m) => !(m in AUTH_PROCEDURE_BUCKETS) && !AUTH_PROCEDURES_NOT_ADDRESS_LIMITED.has(m));
    expect(undecided).toEqual([]);
    // And the table names nothing that does not exist.
    for (const name of [...Object.keys(AUTH_PROCEDURE_BUCKETS), ...AUTH_PROCEDURES_NOT_ADDRESS_LIMITED]) expect(mutations).toContain(name);
    // The five the bucket exists for.
    expect(AUTH_PROCEDURE_BUCKETS).toEqual({
      "auth.signUp": "auth",
      "auth.signIn": "auth",
      "auth.changePassword": "auth",
      "auth.redeemResetCode": "auth",
      "auth.refresh": "authRefresh",
    });
  });
});

describe("the key for an address", () => {
  it("IPv4 is itself", () => {
    expect(addressRateKey("203.0.113.7")).toBe("203.0.113.7");
    expect(addressRateKey(" 203.0.113.7 ")).toBe("203.0.113.7");
  });

  it("IPv6 is its /64 — every address a machine can pick inside its prefix is one key", () => {
    expect(addressRateKey("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2::/64");
    expect(addressRateKey("2001:db8:1:2:ffff:ffff:ffff:ffff")).toBe("2001:db8:1:2::/64");
    expect(addressRateKey("2001:db8:1:2::1")).toBe("2001:db8:1:2::/64");
    expect(addressRateKey("2001:DB8:0001:0002::1")).toBe("2001:db8:1:2::/64");
    expect(addressRateKey("2001:db8:1:3::1")).toBe("2001:db8:1:3::/64");
    expect(addressRateKey("::1")).toBe("0:0:0:0::/64");
    expect(addressRateKey("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
  });

  it("an IPv4 client seen through a dual-stack socket is the same IPv4 client", () => {
    expect(addressRateKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(addressRateKey("::ffff:cb00:7107")).toBe("203.0.113.7");
  });

  it("anything that is not an address shares ONE key", () => {
    for (const junk of ["unknown", "", "not-an-ip", "203.0.113", "203.0.113.7.1", "2001:db8::g", "1.2.3.4, 5.6.7.8", "<script>"]) {
      expect(addressRateKey(junk)).toBe("unknown");
    }
  });
});

describe("the window counter", () => {
  it("spends up to the limit, then refuses until the window closes — and a refusal spends nothing", () => {
    const counter = createWindowCounter(60_000);
    for (let i = 0; i < 3; i++) expect(counter.take("k", 1, 3, 1_000 + i)).toEqual({ allowed: true });
    expect(counter.take("k", 1, 3, 31_000)).toEqual({ allowed: false, retryAfterMs: 30_000 });
    // Still refused a moment before the window (opened at t=1000) closes…
    expect(counter.take("k", 1, 3, 60_999).allowed).toBe(false);
    // …and a fresh budget the moment it does.
    expect(counter.take("k", 3, 3, 61_000)).toEqual({ allowed: true });
  });

  it("is all or nothing: a cost that does not fit is refused whole and leaves the budget untouched", () => {
    const counter = createWindowCounter(60_000);
    expect(counter.take("k", 64, 10, 0).allowed).toBe(false);
    expect(counter.take("k", 10, 10, 1)).toEqual({ allowed: true });
    expect(counter.take("k", 1, 10, 2).allowed).toBe(false);
  });

  it("keeps separate keys separate", () => {
    const counter = createWindowCounter(60_000);
    expect(counter.take("a", 1, 1, 0).allowed).toBe(true);
    expect(counter.take("a", 1, 1, 0).allowed).toBe(false);
    expect(counter.take("b", 1, 1, 0).allowed).toBe(true);
  });

  it("holds a bounded number of keys: sweeps closed windows, and refuses newcomers only while truly full", () => {
    const counter = createWindowCounter(60_000, 3);
    for (const key of ["a", "b", "c"]) expect(counter.take(key, 1, 5, 0).allowed).toBe(true);
    expect(counter.take("d", 1, 5, 1)).toEqual({ allowed: false, retryAfterMs: 60_000 });
    expect(counter.size()).toBe(3);
    // A key that already has a window is still served.
    expect(counter.take("a", 1, 5, 2).allowed).toBe(true);
    // Once the old windows have closed there is room again.
    expect(counter.take("d", 1, 5, 60_000).allowed).toBe(true);
    expect(counter.size()).toBe(1);
  });
});

describe("limits", () => {
  it("default to 10 a minute for password work and 60 for refresh, and take their own env overrides", () => {
    expect(AUTH_RATE_LIMITS).toEqual({ auth: 10, authRefresh: 60 });
    expect(resolveAuthLimits({})).toEqual({ auth: 10, authRefresh: 60 });
    expect(resolveAuthLimits({ RATE_LIMIT_AUTH: "25" })).toEqual({ auth: 25, authRefresh: 60 });
    expect(resolveAuthLimits({ RATE_LIMIT_AUTH_REFRESH: "120" })).toEqual({ auth: 10, authRefresh: 120 });
    for (const bad of ["nope", "0", "-5", ""]) expect(resolveAuthLimits({ RATE_LIMIT_AUTH: bad }).auth).toBe(10);
  });
});

describe("AUTH_MODE=local — sign-in is limited by client address", () => {
  const LOCAL = { AUTH_MODE: "local" };

  it("429s the address once its budget is spent, says so, and never runs the procedure", async () => {
    app = await buildApp({ ...LOCAL, RATE_LIMIT_AUTH: "3" });
    for (let i = 0; i < 3; i++) expect((await post("auth.signIn", from("203.0.113.5"))).statusCode).toBe(200);
    const blocked = await post("auth.signIn", from("203.0.113.5"));
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({ statusCode: 429, error: "Too Many Requests" });
    expect(blocked.json().message).toMatch(/limit 3 per minute/);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(Number(blocked.headers["retry-after"])).toBeLessThanOrEqual(60);
    expect(ran["auth.signIn"]).toBe(3);
    // Another address has its own budget.
    expect((await post("auth.signIn", from("203.0.113.6"))).statusCode).toBe(200);
  });

  it("the default is 10 a minute", async () => {
    app = await buildApp(LOCAL);
    for (let i = 0; i < 10; i++) expect((await post("auth.signIn", from("203.0.113.5"))).statusCode).toBe(200);
    expect((await post("auth.signIn", from("203.0.113.5"))).statusCode).toBe(429);
  });

  it("FORGED BEARERS DO NOT HELP: a fresh `sub` per request is still the same address", async () => {
    app = await buildApp({ ...LOCAL, RATE_LIMIT_AUTH: "3" });
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) {
      const res = await post("auth.signIn", { ...from("203.0.113.5"), authorization: `Bearer ${fakeToken(`made-up-${i}`)}` });
      statuses.push(res.statusCode);
    }
    expect(statuses).toEqual([200, 200, 200, 429, 429, 429, 429, 429]);
    expect(ran["auth.signIn"]).toBe(3);
  });

  it("a real bearer does not move a caller to a per-account counter either (changePassword carries one)", async () => {
    app = await buildApp({ ...LOCAL, RATE_LIMIT_AUTH: "2" });
    const bearer = { authorization: `Bearer ${fakeToken("l_someone")}` };
    expect((await post("auth.changePassword", { ...from("203.0.113.5"), ...bearer })).statusCode).toBe(200);
    expect((await post("auth.changePassword", { ...from("203.0.113.5"), ...bearer })).statusCode).toBe(200);
    expect((await post("auth.changePassword", { ...from("203.0.113.5"), ...bearer })).statusCode).toBe(429);
    // The same account from another address is a different budget.
    expect((await post("auth.changePassword", { ...from("203.0.113.9"), ...bearer })).statusCode).toBe(200);
  });

  it("signUp, signIn, changePassword and redeemResetCode share ONE counter per address", async () => {
    app = await buildApp({ ...LOCAL, RATE_LIMIT_AUTH: "4" });
    for (const path of ["auth.signUp", "auth.signIn", "auth.changePassword", "auth.redeemResetCode"]) {
      expect((await post(path, from("203.0.113.5"))).statusCode).toBe(200);
    }
    for (const path of ["auth.signUp", "auth.signIn", "auth.changePassword", "auth.redeemResetCode"]) {
      expect((await post(path, from("203.0.113.5"))).statusCode).toBe(429);
    }
  });

  it("refresh has its own counter: spending one never touches the other", async () => {
    app = await buildApp({ ...LOCAL, RATE_LIMIT_AUTH: "2", RATE_LIMIT_AUTH_REFRESH: "3" });
    for (let i = 0; i < 3; i++) expect((await post("auth.refresh", from("203.0.113.5"))).statusCode).toBe(200);
    expect((await post("auth.refresh", from("203.0.113.5"))).statusCode).toBe(429);
    // Refresh is spent; signing in still works…
    expect((await post("auth.signIn", from("203.0.113.5"))).statusCode).toBe(200);
    expect((await post("auth.signIn", from("203.0.113.5"))).statusCode).toBe(200);
    // …until its own budget is spent.
    expect((await post("auth.signIn", from("203.0.113.5"))).statusCode).toBe(429);
  });

  it("the refresh default is 60 a minute", async () => {
    app = await buildApp(LOCAL);
    for (let i = 0; i < 60; i++) expect((await post("auth.refresh", from("203.0.113.5"))).statusCode).toBe(200);
    expect((await post("auth.refresh", from("203.0.113.5"))).statusCode).toBe(429);
  });

  it("BATCHES ARE COUNTED PER CALL: three sign-ins in one request cost three", async () => {
    app = await buildApp({ ...LOCAL, RATE_LIMIT_AUTH: "5" });
    expect((await post("auth.signIn,auth.signIn,auth.signIn", from("203.0.113.5"), 3)).statusCode).toBe(200);
    expect(ran["auth.signIn"]).toBe(3);
    // Two left: a batch of three does not fit and is refused WHOLE…
    expect((await post("auth.signIn,auth.signUp,auth.signIn", from("203.0.113.5"), 3)).statusCode).toBe(429);
    expect(ran["auth.signIn"]).toBe(3);
    expect(ran["auth.signUp"]).toBeUndefined();
    // …and having been refused it spent nothing: two single calls still fit.
    expect((await post("auth.signIn", from("203.0.113.5"))).statusCode).toBe(200);
    expect((await post("auth.signIn", from("203.0.113.5"))).statusCode).toBe(200);
    expect((await post("auth.signIn", from("203.0.113.5"))).statusCode).toBe(429);
  });

  it("padding a batch with other calls changes nothing: only the auth calls are counted, and all of them", async () => {
    app = await buildApp({ ...LOCAL, RATE_LIMIT_AUTH: "2" });
    // (A tRPC batch is all mutations or all queries, so the padding is auth.signOut.)
    expect((await post("auth.signOut,auth.signIn,auth.signOut,auth.signOut,auth.signIn", from("203.0.113.5"), 5)).statusCode).toBe(200);
    expect(ran["auth.signIn"]).toBe(2);
    expect((await post("auth.signOut,auth.signIn", from("203.0.113.5"), 2)).statusCode).toBe(429);
    expect(ran["auth.signIn"]).toBe(2);
  });

  it("a full-size batch of sign-ins is refused before a single one runs", async () => {
    app = await buildApp(LOCAL);
    const paths = Array.from({ length: MAX_BATCH_SIZE }, () => "auth.signIn").join(",");
    expect((await post(paths, from("203.0.113.5"), MAX_BATCH_SIZE)).statusCode).toBe(429);
    expect(ran["auth.signIn"]).toBeUndefined();
  });

  it("the batch-size cap still applies: an oversized batch is refused by tRPC as before, auth calls or not", async () => {
    app = await buildApp({ ...LOCAL, RATE_LIMIT_AUTH: "1000" });
    const size = MAX_BATCH_SIZE + 1;
    const plain = Array.from({ length: size }, () => "player.me").join(",");
    expect((await post(plain, from("203.0.113.5"), size)).statusCode).toBe(400);
    const withAuth = Array.from({ length: size }, () => "auth.signIn").join(",");
    expect((await post(withAuth, from("203.0.113.5"), size)).statusCode).toBe(400);
    expect(ran["auth.signIn"]).toBeUndefined();
  });

  it("NO SPELLING GETS PAST: every URL form that reaches the procedure is counted", async () => {
    // Fastify decodes the path parameter once and tRPC decodes it again, so
    // each of these may or may not run `auth.signIn`. The rule under test does
    // not depend on which: the procedure must never have run more often than
    // the limiter allowed.
    const spellings: Array<[path: string, batch?: number]> = [
      ["auth.signIn"],
      ["auth%2EsignIn"],
      ["auth%252EsignIn"],
      ["%61uth.signIn"],
      ["auth.sign%49n"],
      ["auth%25252EsignIn"],
      ["auth.signIn%2Cauth.signIn", 2],
      ["auth.signIn%252Cauth.signIn", 2],
      ["auth%2EsignIn,auth%252EsignIn", 2],
    ];
    for (const [path, batch] of spellings) {
      app = await buildApp({ ...LOCAL, RATE_LIMIT_AUTH: "2" });
      delete ran["auth.signIn"];
      for (let i = 0; i < 6; i++) await post(path, from("203.0.113.5"), batch);
      expect(ran["auth.signIn"] ?? 0, `spelling ${path}`).toBeLessThanOrEqual(2);
      await app.close();
      app = null;
    }
  });

  it("control for the test above: the encoded spellings really do reach the procedure", async () => {
    app = await buildApp({ ...LOCAL, RATE_LIMIT_AUTH: "1000" });
    await post("auth%2EsignIn", from("203.0.113.5"));
    await post("auth%252EsignIn", from("203.0.113.5"));
    await post("auth.signIn%2Cauth.signIn", from("203.0.113.5"), 2);
    // If this ever drops to 0 the adapters stopped decoding and the test above
    // proves less than it says.
    expect(ran["auth.signIn"]).toBeGreaterThanOrEqual(3);
  });

  it("an IPv6 client cannot rotate through its own /64", async () => {
    app = await buildApp({ ...LOCAL, RATE_LIMIT_AUTH: "3" });
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await post("auth.signIn", from(`2001:db8:aa:bb::${(i + 1).toString(16)}`))).statusCode);
    expect(statuses).toEqual([200, 200, 200, 429, 429, 429]);
    expect((await post("auth.signIn", from("2001:db8:aa:cc::1"))).statusCode).toBe(200);
  });

  it("values that are not addresses all share one budget", async () => {
    app = await buildApp({ ...LOCAL, RATE_LIMIT_AUTH: "2" });
    expect((await post("auth.signIn", from("made-up-1"))).statusCode).toBe(200);
    expect((await post("auth.signIn", from("made-up-2"))).statusCode).toBe(200);
    expect((await post("auth.signIn", from("made-up-3"))).statusCode).toBe(429);
  });

  it("behind our own proxy (CLIENT_IP_SOURCE=proxy) only the last X-Forwarded-For entry counts", async () => {
    app = await buildApp({ ...LOCAL, RATE_LIMIT_AUTH: "2", CLIENT_IP_SOURCE: "proxy" });
    // The caller's own made-up entries are to the LEFT and are ignored.
    for (let i = 0; i < 2; i++) {
      expect((await post("auth.signIn", { "x-forwarded-for": `198.51.100.${i}, 203.0.113.5` })).statusCode).toBe(200);
    }
    expect((await post("auth.signIn", { "x-forwarded-for": "198.51.100.99, 203.0.113.5" })).statusCode).toBe(429);
    expect(logged.some((l) => l.level === 40 && /CLIENT_IP_SOURCE is not 'proxy'/.test(l.msg))).toBe(false);
  });

  it("warns at boot when CLIENT_IP_SOURCE is not 'proxy', and says what the limits are", async () => {
    app = await buildApp({ ...LOCAL, RATE_LIMIT_AUTH: "7" });
    const line = logged.find((l) => l.msg === "auth rate limiting enabled (per client address)");
    expect(line).toMatchObject({ authLimits: { auth: 7, authRefresh: 60 }, ipSource: "gfe" });
    expect(logged.some((l) => l.level === 40 && /CLIENT_IP_SOURCE is not 'proxy'/.test(l.msg))).toBe(true);
  });

  it("auth.methods and auth.signOut are not address-limited", async () => {
    app = await buildApp({ ...LOCAL, RATE_LIMIT_AUTH: "1" });
    expect((await post("auth.signIn", from("203.0.113.5"))).statusCode).toBe(200);
    expect((await post("auth.signIn", from("203.0.113.5"))).statusCode).toBe(429);
    // The address is out of sign-in budget; these still answer, as often as asked.
    for (let i = 0; i < 5; i++) {
      expect((await post("auth.methods", from("203.0.113.5"))).statusCode).toBe(200);
      expect((await post("auth.signOut", from("203.0.113.5"))).statusCode).toBe(200);
    }
  });

  it("the other buckets work as they did, beside the auth ones", async () => {
    app = await buildApp({ ...LOCAL, RATE_LIMIT_AUTH: "100", RATE_LIMIT_DEFAULT: "3" });
    for (let i = 0; i < 3; i++) expect((await post("player.me", from("203.0.113.5"))).statusCode).toBe(200);
    const blocked = await post("player.me", from("203.0.113.5"));
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().message).toMatch(/Easy, captain/);
    // Per bearer `sub` for everything that is NOT an address-limited auth call, as before.
    expect((await post("player.me", { ...from("203.0.113.5"), authorization: `Bearer ${fakeToken("uid-other")}` })).statusCode).toBe(200);
  });

  it("RATE_LIMIT_ENABLED=false switches these off with the rest (and says so)", async () => {
    app = await buildApp({ ...LOCAL, RATE_LIMIT_ENABLED: "false", RATE_LIMIT_AUTH: "1" });
    for (let i = 0; i < 5; i++) expect((await post("auth.signIn", from("203.0.113.5"))).statusCode).toBe(200);
    expect(logged.some((l) => l.level === 40 && l.msg === "rate limiting DISABLED via RATE_LIMIT_ENABLED=false")).toBe(true);
  });
});

describe("AUTH_MODE unset — the hosted game is exactly as it was", () => {
  it("the bucket table is the same six buckets with the same ceilings, and knows nothing of `auth`", () => {
    expect(RATE_LIMITS).toEqual({ default: 240, expensive: 60, ping: 30, probe: 30, connect: 60, report: 30 });
    expect(resolveLimits({})).toEqual({ default: 240, expensive: 60, ping: 30, probe: 30, connect: 60, report: 30 });
    // The auth overrides do not leak into it.
    expect(resolveLimits({ RATE_LIMIT_AUTH: "1", RATE_LIMIT_AUTH_REFRESH: "1" })).toEqual(resolveLimits({}));
  });

  it("auth procedures are classified as before: the default bucket (ping and expensive unchanged)", () => {
    for (const path of ["auth.signIn", "auth.signUp", "auth.refresh", "auth.changePassword", "auth.redeemResetCode", "auth.methods", "auth.signOut"]) {
      expect(bucketFor(`/trpc/${path}`)).toBe("default");
    }
    expect(bucketFor("/trpc/auth.signIn,nav.warpPreview?batch=1")).toBe("expensive");
    expect(bucketFor("/trpc/ping")).toBe("ping");
    expect(bucketFor("/ready")).toBe("probe");
    expect(bucketFor("/trpc")).toBe("connect");
  });

  it.each([{}, { AUTH_MODE: "" }, { AUTH_MODE: "firebase" }])("%j: no address counter exists — the key is still the bearer's sub, then the address", async (env) => {
    app = await buildApp({ ...env, RATE_LIMIT_DEFAULT: "2" });
    // Same address, a new sub each time: each is its own (default-bucket)
    // counter, exactly as for any other procedure today.
    for (let i = 0; i < 6; i++) {
      const res = await post("auth.signIn", { ...from("203.0.113.5"), authorization: `Bearer ${fakeToken(`uid-${i}`)}` });
      expect(res.statusCode).toBe(200);
    }
    // One sub: limited at the DEFAULT ceiling, with the default bucket's message.
    const one = { ...from("203.0.113.5"), authorization: `Bearer ${fakeToken("uid-same")}` };
    expect((await post("auth.signIn", one)).statusCode).toBe(200);
    expect((await post("auth.signIn", one)).statusCode).toBe(200);
    const blocked = await post("auth.signIn", one);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().message).toMatch(/Easy, captain/);
    // …and that counter is shared with every other default-bucket procedure.
    expect((await post("player.me", one)).statusCode).toBe(429);
    // No bearer: keyed on the address.
    expect((await post("auth.signIn", from("203.0.113.8"))).statusCode).toBe(200);
    expect((await post("player.me", from("203.0.113.8"))).statusCode).toBe(200);
    expect((await post("auth.signIn", from("203.0.113.8"))).statusCode).toBe(429);
  });

  it("a batch of sign-ins is one request, as every batch is today", async () => {
    app = await buildApp({ RATE_LIMIT_DEFAULT: "2" });
    expect((await post("auth.signIn,auth.signIn,auth.signIn,auth.signIn,auth.signIn", from("203.0.113.5"), 5)).statusCode).toBe(200);
    expect(ran["auth.signIn"]).toBe(5);
  });

  it("logs the one line it always logged, with the same fields, and nothing about auth", async () => {
    app = await buildApp({});
    const lines = logged.filter((l) => /rate limit/i.test(l.msg));
    expect(lines.map((l) => l.msg)).toEqual(["rate limiting enabled"]);
    expect(lines[0]).toMatchObject({
      limits: { default: 240, expensive: 60, ping: 30, probe: 30, connect: 60, report: 30 },
      ipSource: "gfe",
    });
    expect(Object.keys(lines[0]!.limits as object).sort()).toEqual(["connect", "default", "expensive", "ping", "probe", "report"]);
    expect(lines[0]).not.toHaveProperty("authLimits");
  });
});
