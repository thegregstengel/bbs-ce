/**
 * Built-in accounts end to end (AUTH_MODE=local) — over real HTTP, through
 * the REAL request-context function (context.ts → auth.ts → auth/local.ts),
 * against real Postgres. Nothing here is stubbed: tokens are signed with a key
 * file this test's process generates, exactly as a first boot would, and
 * passwords are hashed at the production cost (which is why this file is slow
 * and sets its own timeout). The one wrapper is a pass-through spy on
 * `verifyPassword`, so a test can see THAT a hash was spent without timing it.
 *
 * The walk a new player takes on a self-hosted BBS:
 *   auth.signUp → access token → player.bootstrap → player.joinSeason → nav.move
 * and then every way it is supposed to fail.
 *
 * THE SEAM'S SECOND PROMISE is also held here: in local mode firebase-admin
 * is never loaded. Three checks, on the process that just ran the whole
 * server graph (router, context, verifier) and served real requests:
 *   1. load markers — `vi.mock` factories for auth/firebase.js and for each
 *      firebase-admin entry point record (and refuse) any import;
 *   2. Node's own module cache — firebase-admin is CommonJS, so if anything
 *      had loaded it, its files would be in `require.cache`. The same cache
 *      visibly holds Fastify (the control), so an empty result means "not
 *      loaded", not "cannot see";
 *   3. the source walk in auth-mode.test.ts (no file but auth/firebase.ts
 *      imports firebase-admin at all).
 * Vitest runs each test file in its own process, which is what makes (2)
 * meaningful; if that ever changes, (2) fails loudly rather than passing.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPrivateKey, randomUUID } from "node:crypto";
import { readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { fastifyTRPCPlugin } from "@trpc/server/adapters/fastify";
import { eq, sql } from "drizzle-orm";
import {
  authSessions,
  createDb,
  galaxies,
  localAccounts,
  seasons,
  sectorLinks,
  sectors,
  seedMarketConfig,
  seedShipCatalog,
  users,
  type Db,
} from "@bbs/db";
import { DELETED_ACCOUNT_NAME, PASSWORD_MIN_LENGTH } from "@bbs/contracts";
import { DEFAULT_PROFANITY_DENYLIST } from "@bbs/domain";

// Decided BEFORE any import below runs: the mode is read when auth.ts loads.
const env = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const keyFile = join(mkdtempSync(join(tmpdir(), "bbs-auth-local-")), "secrets", "auth-signing-key.pem");
  process.env.AUTH_MODE = "local";
  process.env.AUTH_SIGNING_KEY_FILE = keyFile;
  delete process.env.FIREBASE_PROJECT_ID;
  delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
  return { keyFile };
});

const marker = vi.hoisted(() => ({ firebaseLoads: [] as string[] }));
function refuse(name: string) {
  return () => {
    marker.firebaseLoads.push(name);
    throw new Error(`LOAD MARKER: ${name} was loaded in local mode`);
  };
}
vi.mock("../auth/firebase.js", refuse("auth/firebase.js"));
vi.mock("firebase-admin", refuse("firebase-admin"));
vi.mock("firebase-admin/app", refuse("firebase-admin/app"));
vi.mock("firebase-admin/auth", refuse("firebase-admin/auth"));
vi.mock("firebase-admin/app-check", refuse("firebase-admin/app-check"));

// Pass-through spy: the real function runs; a test can count its calls.
vi.mock("../auth/password.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../auth/password.js")>();
  return { ...real, verifyPassword: vi.fn(real.verifyPassword) };
});

import { APPCHECK_LOG_MSG, APPCHECK_MODE_MSG } from "../appcheck.js";
import { authMode, logAppCheckMode } from "../auth.js";
import { signAccessToken } from "../auth/accessToken.js";
import { AUTH_MODE_LOCAL_MSG, createLocalVerifier } from "../auth/local.js";
import { verifyPassword } from "../auth/password.js";
import { buildCreateContext } from "../context.js";
import { LocalAuthError, signInWithPassword } from "../repos/localAccounts.js";
import { appRouter } from "../router.js";
import { MAX_BATCH_SIZE, buildOnError } from "../transport.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
const COOKIE = "bbs_refresh";

let db: Db;
let app: FastifyInstance;
let base = "";

/**
 * Every log line the server writes, through Fastify's REAL logger (the same
 * `logger` option index.ts uses, pointed at an array instead of stdout) — so
 * "this is never logged" is tested against what production would print.
 */
const logged: Array<Record<string, unknown> & { msg?: string }> = [];
const logStream = { write: (line: string) => void logged.push(JSON.parse(line)) };

// Real-cost password hashes: a sign-up or sign-in is about half a second of
// CPU, and more while the rest of the suite runs beside it.
vi.setConfig({ testTimeout: 60_000 });

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "auth-local-tests");
  await seedShipCatalog(db, "auth-local-tests");

  // The production plugin options, with the production context function.
  app = Fastify({ logger: { level: "info", stream: logStream }, maxParamLength: 5000 });
  await app.register(fastifyTRPCPlugin, {
    prefix: "/trpc",
    trpcOptions: {
      router: appRouter,
      createContext: buildCreateContext({ db, log: app.log }),
      allowMethodOverride: true,
      maxBatchSize: MAX_BATCH_SIZE,
      onError: buildOnError(app.log),
    },
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await app?.close();
  rmSync(dirname(dirname(env.keyFile)), { recursive: true, force: true });
});

// ── helpers ────────────────────────────────────────────────────────────────

/** Replies are read as plain JSON off the wire, the way an untyped client sees them. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

interface Reply<T = Json> {
  status: number;
  data: T;
  error: { message: string; data: { code: string; httpStatus: number } } | undefined;
  setCookie: string[];
}

/** One tRPC call over HTTP, as any client would make it. */
async function call<T = Json>(
  path: string,
  input?: unknown,
  opts: { bearer?: string; cookie?: string; headers?: Record<string, string> } = {}
): Promise<Reply<T>> {
  const res = await fetch(`${base}/trpc/${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": "Mozilla/5.0 (test) Firefox/140",
      ...(opts.bearer ? { authorization: `Bearer ${opts.bearer}` } : {}),
      ...(opts.cookie ? { cookie: opts.cookie } : {}),
      ...opts.headers,
    },
    ...(input === undefined ? {} : { body: JSON.stringify(input) }),
  });
  const body = (await res.json()) as { result?: { data: T }; error?: Reply["error"] };
  return { status: res.status, data: body.result?.data as T, error: body.error, setCookie: res.headers.getSetCookie() };
}

/** `bbs_refresh=<token>` out of a Set-Cookie list — what a browser would store and send back. */
function cookieFrom(reply: Reply): string {
  const header = reply.setCookie.find((c) => c.startsWith(`${COOKIE}=`));
  if (!header) throw new Error(`no ${COOKIE} cookie in ${JSON.stringify(reply.setCookie)}`);
  return header.split(";")[0]!;
}

const uniqueLogin = (prefix = "pilot") => `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
const PASSWORD = "correct horse battery staple";

async function signUp(loginName = uniqueLogin(), password = PASSWORD) {
  const reply = await call("auth.signUp", { loginName, password });
  expect(reply.status).toBe(200);
  return { loginName, password, uid: reply.data.uid as string, accessToken: reply.data.accessToken as string, cookie: cookieFrom(reply), reply };
}

/** A two-sector galaxy with an open season: 0 ↔ 1. */
async function createWorld(): Promise<string> {
  const id = `auth-local-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 2, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "fed_core" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const },
  ]);
  await db.insert(sectorLinks).values([
    { galaxyId: id, fromSector: 0, toSector: 1 },
    { galaxyId: id, fromSector: 1, toSector: 0 },
  ]);
  return id;
}

const accountRows = (uid: string) => db.select().from(localAccounts).where(eq(localAccounts.uid, uid));
const sessionRows = (uid: string) => db.select().from(authSessions).where(eq(authSessions.uid, uid));

// ── the tests ──────────────────────────────────────────────────────────────

describe("local mode boots as local mode", () => {
  it("selects the local verifier and says so in one boot line (no App Check banner)", () => {
    expect(authMode).toBe("local");
    const info = vi.fn();
    const warn = vi.fn();
    logAppCheckMode({ info, warn });
    expect(info).toHaveBeenCalledTimes(1);
    const [fields, msg] = info.mock.calls[0]!;
    expect(msg).toBe(AUTH_MODE_LOCAL_MSG);
    expect(msg).toBe("auth mode: local (built-in accounts)");
    expect(fields).toEqual({
      authMode: "local",
      signingKeyFile: env.keyFile,
      signingKeyCreated: true,
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlDays: 60,
    });
    expect(Object.values(APPCHECK_MODE_MSG)).not.toContain(msg);
    expect(warn).not.toHaveBeenCalled();
  });

  it("generated its signing key on first boot, readable by the owner only", () => {
    expect(statSync(env.keyFile).mode & 0o777).toBe(0o600);
    expect(createPrivateKey(readFileSync(env.keyFile)).asymmetricKeyType).toBe("ed25519");
  });

  it("refuses to boot without a key file path — never an in-memory key", () => {
    expect(() => createLocalVerifier({})).toThrow(/AUTH_MODE=local needs AUTH_SIGNING_KEY_FILE/);
    expect(() => createLocalVerifier({ AUTH_SIGNING_KEY_FILE: "" })).toThrow(/AUTH_MODE=local needs AUTH_SIGNING_KEY_FILE/);
  });

  it("auth.methods reports local and what it supports", async () => {
    const reply = await call("auth.methods");
    expect(reply.status).toBe(200);
    expect(reply.data).toEqual({
      mode: "local",
      local: {
        signUp: true,
        loginName: { minLength: 3, maxLength: 24 },
        password: { minLength: 10, maxLength: 200 },
        refreshTransports: ["cookie", "body"],
      },
    });
  });
});

describe("★ sign-up → token → bootstrap → join a season → a move", () => {
  it("walks the whole path with nothing but a login name and a password", async () => {
    const loginName = uniqueLogin();

    // ── SIGN UP: an account and a session; the refresh token is a cookie ──
    const signedUp = await call("auth.signUp", { loginName: `  ${loginName.toUpperCase()}  `, password: PASSWORD });
    expect(signedUp.status).toBe(200);
    const { uid, accessToken } = signedUp.data;
    expect(uid).toMatch(/^l_[0-9a-f]{32}$/);
    expect(signedUp.data.loginName).toBe(loginName); // stored lower-cased and trimmed
    expect(signedUp.data.refreshToken).toBeNull(); // cookie transport: never in the body
    expect(Date.parse(signedUp.data.accessTokenExpiresAt) - Date.now()).toBeGreaterThan(3500_000);
    expect(Date.parse(signedUp.data.refreshTokenExpiresAt) - Date.now()).toBeGreaterThan(59 * 86_400_000);
    expect(signedUp.setCookie).toHaveLength(1);
    expect(signedUp.setCookie[0]).toMatch(/^bbs_refresh=[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}; Max-Age=518\d{4}; Path=\/trpc; HttpOnly; SameSite=Strict$/);

    // The account exists; the `users` row does NOT — that is bootstrap's job.
    const [account] = await accountRows(uid);
    expect(account).toMatchObject({ loginName, email: null, emailVerified: false, failedAttempts: 0, lockedUntil: null, disabledAt: null });
    expect(account!.passwordHash.startsWith("$scrypt$ln=15,r=8,p=3$")).toBe(true);
    expect(account!.passwordHash).not.toContain(PASSWORD);
    expect(await db.select().from(users).where(eq(users.id, uid))).toHaveLength(0);
    // The session stores a hash, not the token; and which kind of client it is.
    const [session] = await sessionRows(uid);
    const refreshSecret = cookieFrom(signedUp).split(".")[1]!;
    expect(session!.refreshTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(session)).not.toContain(refreshSecret);
    expect(session!.clientFamily).toBe("browser");
    expect(session!.revokedAt).toBeNull();

    // ── THE TOKEN IS WHO YOU ARE ──
    const who = await call("authedPing", {}, { bearer: accessToken });
    expect(who.status).toBe(200);
    expect(who.data.uid).toBe(uid);

    // ── BOOTSTRAP: unchanged procedure, new kind of uid ──
    const boot = await call("player.bootstrap", { displayName: `Cap ${randomUUID().replace(/-/g, "").slice(0, 8)}` }, { bearer: accessToken });
    expect(boot.status).toBe(200);
    expect(boot.data.created).toBe(true);
    const [user] = await db.select().from(users).where(eq(users.id, uid));
    expect(user).toMatchObject({ id: uid, email: null });

    // ── JOIN + MOVE ──
    const seasonId = await createWorld();
    const joined = await call("player.joinSeason", { seasonId }, { bearer: accessToken });
    expect(joined.status).toBe(200);
    expect(joined.data.ship.classKey).toBe("starter_scout");
    const moved = await call("nav.move", { fromSector: 0, toSector: 1 }, { bearer: accessToken });
    expect(moved.status).toBe(200);
    const me = await call("player.me", undefined, { bearer: accessToken });
    expect(me.data.enrollment.player.sectorNumber).toBe(1);
  });

  it("the context says provider 'local', no email, App Check not evaluated — over HTTP and over a WS connection", async () => {
    const { uid, accessToken } = await signUp();
    const createContext = buildCreateContext({ db, log: app.log });
    const expected = { uid, appCheckVerified: false, emailVerified: false, signInProvider: "local", email: null };

    const http = await createContext({
      req: { headers: { authorization: `Bearer ${accessToken}`, "x-firebase-appcheck": "ignored-in-local-mode" } },
      path: "player.me",
    });
    expect(http.auth).toEqual(expected);
    expect(http.transport).toBe("http");
    expect(http.localAuth).toBeDefined();

    // Browsers cannot set headers on a WebSocket: the token rides connectionParams.
    const ws = await createContext({ req: { headers: {} }, info: { connectionParams: { token: accessToken } } });
    expect(ws.auth).toEqual(expected);
    expect(ws.transport).toBe("ws");

    const anonymous = await createContext({ req: { headers: {} }, path: "ping" });
    expect(anonymous.auth).toEqual({ uid: null, appCheckVerified: false, emailVerified: false, signInProvider: null, email: null });
  });
});

describe("sign-up rules", () => {
  it("rejects a duplicate login name, whatever its case", async () => {
    const { loginName } = await signUp();
    for (const variant of [loginName, loginName.toUpperCase(), ` ${loginName} `]) {
      const again = await call("auth.signUp", { loginName: variant, password: "another long password" });
      expect(again.status).toBe(409);
      expect(again.error).toMatchObject({ message: "That login name is taken. Please choose another.", data: { code: "CONFLICT" } });
      expect(again.setCookie).toEqual([]);
    }
    expect(await db.select().from(localAccounts).where(eq(localAccounts.loginName, loginName))).toHaveLength(1);
  });

  it("two sign-ups racing for one name: exactly one wins", async () => {
    const loginName = uniqueLogin("race");
    const results = await Promise.all([1, 2, 3].map(() => call("auth.signUp", { loginName, password: PASSWORD })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(await db.select().from(localAccounts).where(eq(localAccounts.loginName, loginName))).toHaveLength(1);
  });

  it.each(["ab", "x".repeat(25), "has space", "émile", "semi;colon", "dot.name", ""])("rejects the login name %j", async (loginName) => {
    const reply = await call("auth.signUp", { loginName, password: PASSWORD });
    expect(reply.status).toBe(400);
    expect(reply.error!.data.code).toBe("BAD_REQUEST");
  });

  it("accepts every character the rule allows", async () => {
    const loginName = `a_b-c${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    expect((await call("auth.signUp", { loginName, password: PASSWORD })).status).toBe(200);
  });

  it("requires a password of at least 10 characters — and nothing else about it", async () => {
    const short = await call("auth.signUp", { loginName: uniqueLogin(), password: "9 chars.." });
    expect(short.status).toBe(400);
    expect(short.error!.message).toBe("Password must be 10-200 characters.");
    expect(PASSWORD_MIN_LENGTH).toBe(10);
    // No composition rules: ten identical lower-case letters are accepted.
    expect((await call("auth.signUp", { loginName: uniqueLogin(), password: "aaaaaaaaaa" })).status).toBe(200);
    // Length is counted in characters: ten emoji are ten.
    expect((await call("auth.signUp", { loginName: uniqueLogin(), password: "🚀".repeat(10) })).status).toBe(200);
    expect((await call("auth.signUp", { loginName: uniqueLogin(), password: "🚀".repeat(9) })).status).toBe(400);
    expect((await call("auth.signUp", { loginName: uniqueLogin(), password: "p".repeat(201) })).status).toBe(400);
    expect((await call("auth.signUp", { loginName: uniqueLogin(), password: "p".repeat(200) })).status).toBe(200);
  });

  it("screens login names with the same denylist as captain names — also through _ and -", async () => {
    const word = DEFAULT_PROFANITY_DENYLIST[0]!;
    const split = `${word.slice(0, 2)}_${word.slice(2)}`;
    for (const loginName of [`${word}${randomUUID().slice(0, 6)}`, `x-${split}-${randomUUID().slice(0, 4)}`]) {
      const reply = await call("auth.signUp", { loginName, password: PASSWORD });
      expect(reply.status).toBe(400);
      expect(reply.error!.message).toBe("That login name isn't allowed. Please choose another.");
    }
  });
});

describe("sign-in", () => {
  it("signs in with the right password, in any case of the login name", async () => {
    const { loginName, uid } = await signUp();
    const reply = await call("auth.signIn", { loginName: loginName.toUpperCase(), password: PASSWORD });
    expect(reply.status).toBe(200);
    expect(reply.data.uid).toBe(uid);
    expect((await call("authedPing", {}, { bearer: reply.data.accessToken })).data.uid).toBe(uid);
    expect(await sessionRows(uid)).toHaveLength(2); // sign-up's and this one
  });

  it("gives the SAME answer for a wrong password and for a login that does not exist", async () => {
    const { loginName } = await signUp();
    const wrongPassword = await call("auth.signIn", { loginName, password: "not the right password" });
    const noSuchLogin = await call("auth.signIn", { loginName: uniqueLogin("ghost"), password: PASSWORD });
    const impossibleLogin = await call("auth.signIn", { loginName: "no such login!", password: "x" });

    for (const reply of [wrongPassword, noSuchLogin, impossibleLogin]) {
      expect(reply.status).toBe(401);
      expect(reply.error!.message).toBe("Wrong login name or password.");
      expect(reply.error!.data.code).toBe("UNAUTHORIZED");
      expect(reply.setCookie).toEqual([]);
    }
    expect({ message: noSuchLogin.error!.message, code: noSuchLogin.error!.data.code, status: noSuchLogin.status }).toEqual({
      message: wrongPassword.error!.message,
      code: wrongPassword.error!.data.code,
      status: wrongPassword.status,
    });
  });

  it("spends a full-cost password hash on an unknown login too, so timing does not tell the two apart", async () => {
    const spy = vi.mocked(verifyPassword);
    spy.mockClear();
    const failure = await signInWithPassword(db, { loginName: uniqueLogin("ghost"), password: PASSWORD, clientFamily: "other", now: new Date() }).catch(
      (err: unknown) => err
    );
    expect(failure).toBeInstanceOf(LocalAuthError);
    expect((failure as LocalAuthError).code).toBe("BAD_CREDENTIALS");
    // One verification ran, against a decoy hash made at the production cost.
    expect(spy).toHaveBeenCalledTimes(1);
    const [password, against] = spy.mock.calls[0]!;
    expect(password).toBe(PASSWORD);
    expect(against.startsWith("$scrypt$ln=15,r=8,p=3$")).toBe(true);
    // The decoy is a hash of random bytes nobody knows — it never matches.
    expect(await spy.mock.results[0]!.value).toBe(false);
  });

  it("a disabled account cannot sign in or refresh — and says so only to someone who knows the password", async () => {
    const { loginName, uid, cookie } = await signUp();
    await db.update(localAccounts).set({ disabledAt: new Date() }).where(eq(localAccounts.uid, uid));

    const right = await call("auth.signIn", { loginName, password: PASSWORD });
    expect(right.status).toBe(403);
    expect(right.error!.message).toBe("This account has been disabled.");
    const wrong = await call("auth.signIn", { loginName, password: "not the right password" });
    expect(wrong.status).toBe(401);
    expect(wrong.error!.message).toBe("Wrong login name or password.");

    const refresh = await call("auth.refresh", {}, { cookie });
    expect(refresh.status).toBe(401);
    expect((await sessionRows(uid)).every((s) => s.revokedAt !== null)).toBe(true);
  });
});

describe("refresh", () => {
  it("rotates: a new access token and a new refresh token; the old refresh token stops working", async () => {
    const { uid, cookie: first } = await signUp();
    const [before] = await sessionRows(uid);

    const refreshed = await call("auth.refresh", {}, { cookie: first });
    expect(refreshed.status).toBe(200);
    expect(refreshed.data.uid).toBe(uid);
    expect(refreshed.data.refreshToken).toBeNull();
    const second = cookieFrom(refreshed);
    expect(second).not.toBe(first);
    expect((await call("authedPing", {}, { bearer: refreshed.data.accessToken })).data.uid).toBe(uid);

    // Same session row, new secret — the table does not grow with use.
    const rows = await sessionRows(uid);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(before!.id);
    expect(rows[0]!.refreshTokenHash).not.toBe(before!.refreshTokenHash);
    expect(rows[0]!.lastUsedAt.getTime()).toBeGreaterThanOrEqual(before!.lastUsedAt.getTime());

    // The token that was just used is dead.
    const replay = await call("auth.refresh", {}, { cookie: first });
    expect(replay.status).toBe(401);
    expect(replay.error).toMatchObject({ message: "Your session has ended. Please sign in again.", data: { code: "UNAUTHORIZED" } });
    expect(replay.setCookie).toEqual(["bbs_refresh=; Max-Age=0; Path=/trpc; HttpOnly; SameSite=Strict"]);
  });

  it("REUSE REVOKES THE SESSION: once a used token shows up again, the newest token is dead too", async () => {
    const { uid, cookie: first } = await signUp();
    const second = cookieFrom(await call("auth.refresh", {}, { cookie: first }));

    // Whoever holds the old copy presents it…
    expect((await call("auth.refresh", {}, { cookie: first })).status).toBe(401);
    // …and that ends the session for whoever holds the new one as well.
    expect((await call("auth.refresh", {}, { cookie: second })).status).toBe(401);
    const [session] = await sessionRows(uid);
    expect(session!.revokedAt).not.toBeNull();

    // Signing in again is the way back.
    const { loginName } = (await accountRows(uid))[0]!;
    expect((await call("auth.signIn", { loginName, password: PASSWORD })).status).toBe(200);
  });

  it("two refreshes of one token at the same instant: one succeeds, and the session ends", async () => {
    const { uid, cookie } = await signUp();
    const [a, b] = await Promise.all([call("auth.refresh", {}, { cookie }), call("auth.refresh", {}, { cookie })]);
    expect([a.status, b.status].sort()).toEqual([200, 401]);
    const winner = a.status === 200 ? a : b;
    expect((await call("auth.refresh", {}, { cookie: cookieFrom(winner) })).status).toBe(401);
    expect((await sessionRows(uid))[0]!.revokedAt).not.toBeNull();
  });

  it("refuses everything that is not a live refresh token, all with the same answer", async () => {
    const { cookie } = await signUp();
    const [sessionId, secret] = cookie.slice(`${COOKIE}=`.length).split(".") as [string, string];
    const wrongSecret = `${COOKIE}=${sessionId}.${Buffer.alloc(32, 1).toString("base64url")}`;
    const unknownSession = `${COOKIE}=${randomUUID()}.${secret}`;
    for (const presented of [undefined, `${COOKIE}=garbage`, `${COOKIE}=not-a-uuid.${secret}`, unknownSession, wrongSecret]) {
      const reply = await call("auth.refresh", {}, presented ? { cookie: presented } : {});
      expect(reply.status).toBe(401);
      expect(reply.error!.message).toBe("Your session has ended. Please sign in again.");
    }
  });

  it("what a session id ALONE can do: end that session through reuse detection — and get nothing for it", async () => {
    // Pinned on purpose. `auth.refresh` cannot tell "a session id with a made-up
    // secret" from "a token that was already used", so it shuts the session.
    // The caller learns nothing and is issued nothing; the owner signs in again.
    const { uid, loginName, cookie } = await signUp();
    const sessionId = cookie.slice(`${COOKIE}=`.length).split(".")[0]!;
    const forged = `${COOKIE}=${sessionId}.${Buffer.alloc(32, 0x5a).toString("base64url")}`;

    const reply = await call("auth.refresh", {}, { cookie: forged });
    expect(reply.status).toBe(401);
    expect(reply.error!.message).toBe("Your session has ended. Please sign in again.");
    expect(reply.data).toBeUndefined(); // no token of any kind
    expect((await sessionRows(uid))[0]!.revokedAt).not.toBeNull();
    expect((await call("auth.refresh", {}, { cookie })).status).toBe(401);
    // Only that session: the account and its password are untouched.
    expect((await call("auth.signIn", { loginName, password: PASSWORD })).status).toBe(200);
  });

  it("an expired session cannot be refreshed", async () => {
    const { uid, cookie } = await signUp();
    await db.execute(sql`update auth_sessions set created_at = now() - interval '61 days', expires_at = now() - interval '1 day' where uid = ${uid}`);
    expect((await call("auth.refresh", {}, { cookie })).status).toBe(401);
  });

  it("marks the cookie Secure when the request arrived over HTTPS", async () => {
    const { loginName } = await signUp();
    const https = await call("auth.signIn", { loginName, password: PASSWORD }, { headers: { "x-forwarded-proto": "https" } });
    expect(https.setCookie[0]).toMatch(/; HttpOnly; SameSite=Strict; Secure$/);
    const refreshed = await call("auth.refresh", {}, { cookie: cookieFrom(https), headers: { "x-forwarded-proto": "https" } });
    expect(refreshed.setCookie[0]).toMatch(/; Secure$/);
  });
});

describe("body transport — for clients that are not browsers", () => {
  it("returns the refresh token in the body and never sets a cookie", async () => {
    const { loginName, uid } = await signUp();
    const signedIn = await call("auth.signIn", { loginName, password: PASSWORD, refreshTransport: "body" });
    expect(signedIn.status).toBe(200);
    expect(signedIn.setCookie).toEqual([]);
    const first = signedIn.data.refreshToken as string;
    expect(first).toMatch(/^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);

    const refreshed = await call("auth.refresh", { refreshTransport: "body", refreshToken: first });
    expect(refreshed.status).toBe(200);
    expect(refreshed.setCookie).toEqual([]);
    expect(refreshed.data.refreshToken).not.toBe(first);
    expect((await call("authedPing", {}, { bearer: refreshed.data.accessToken })).data.uid).toBe(uid);

    // Rotation applies here too.
    expect((await call("auth.refresh", { refreshTransport: "body", refreshToken: first })).status).toBe(401);
  });

  it("sign-up can use it as well", async () => {
    const reply = await call("auth.signUp", { loginName: uniqueLogin(), password: PASSWORD, refreshTransport: "body" });
    expect(reply.status).toBe(200);
    expect(reply.setCookie).toEqual([]);
    expect(typeof reply.data.refreshToken).toBe("string");
  });

  it("does not fall back to the cookie: body transport with no token is refused even if a good cookie is present", async () => {
    const { cookie } = await signUp();
    const reply = await call("auth.refresh", { refreshTransport: "body" }, { cookie });
    expect(reply.status).toBe(401);
    // …and the cookie's session is untouched.
    expect((await call("auth.refresh", {}, { cookie })).status).toBe(200);
  });

  it("the cookie transport ignores a token in the body", async () => {
    const { loginName } = await signUp();
    const body = await call("auth.signIn", { loginName, password: PASSWORD, refreshTransport: "body" });
    const reply = await call("auth.refresh", { refreshToken: body.data.refreshToken });
    expect(reply.status).toBe(401);
  });
});

describe("sign-out", () => {
  it("with the right token: revokes the session and clears the cookie; the refresh token no longer works", async () => {
    const { uid, cookie } = await signUp();
    const out = await call("auth.signOut", {}, { cookie });
    expect(out.status).toBe(200);
    expect(out.data).toEqual({ signedOut: true });
    expect(out.setCookie).toEqual(["bbs_refresh=; Max-Age=0; Path=/trpc; HttpOnly; SameSite=Strict"]);
    expect((await sessionRows(uid))[0]!.revokedAt).not.toBeNull();
    expect((await call("auth.refresh", {}, { cookie })).status).toBe(401);
  });

  it("the right session id with a WRONG secret does not sign anyone out — the real token still refreshes", async () => {
    const { uid, cookie } = await signUp();
    const [sessionId, realSecret] = cookie.slice(`${COOKIE}=`.length).split(".") as [string, string];
    const wrongSecret = Buffer.alloc(32, 0x5a).toString("base64url");
    expect(wrongSecret).not.toBe(realSecret);
    const forged = `${sessionId}.${wrongSecret}`;

    // Someone who knows the session id — by either transport.
    for (const attempt of [
      () => call("auth.signOut", {}, { cookie: `${COOKIE}=${forged}` }),
      () => call("auth.signOut", { refreshTransport: "body", refreshToken: forged }),
    ]) {
      const out = await attempt();
      // The answer gives nothing away: same status, same body as a real sign-out.
      expect(out.status).toBe(200);
      expect(out.data).toEqual({ signedOut: true });
    }
    // The cookie transport still clears the CALLER's cookie; the body transport sets none.
    expect((await call("auth.signOut", {}, { cookie: `${COOKIE}=${forged}` })).setCookie).toEqual([
      "bbs_refresh=; Max-Age=0; Path=/trpc; HttpOnly; SameSite=Strict",
    ]);

    // Nothing was revoked, and the owner's token works.
    const [session] = await sessionRows(uid);
    expect(session!.id).toBe(sessionId);
    expect(session!.revokedAt).toBeNull();
    const refreshed = await call("auth.refresh", {}, { cookie });
    expect(refreshed.status).toBe(200);
    expect(refreshed.data.uid).toBe(uid);
  });

  it("a token that was already rotated away does not sign the session out either", async () => {
    const { uid, cookie: first } = await signUp();
    const second = cookieFrom(await call("auth.refresh", {}, { cookie: first }));
    expect((await call("auth.signOut", {}, { cookie: first })).data).toEqual({ signedOut: true });
    expect((await sessionRows(uid))[0]!.revokedAt).toBeNull();
    expect((await call("auth.refresh", {}, { cookie: second })).status).toBe(200);
  });

  it("garbage is a no-op: nothing is revoked, and the answer is still 'signed out'", async () => {
    const { uid, cookie } = await signUp();
    const secret = cookie.split(".")[1]!;
    for (const junk of ["garbage", "not-a-uuid.also-not-a-secret", `${randomUUID()}.${secret}`, `${cookie.slice(`${COOKIE}=`.length)}AAAA`, ".", ""]) {
      const viaCookie = await call("auth.signOut", {}, junk ? { cookie: `${COOKIE}=${junk}` } : {});
      expect(viaCookie.status).toBe(200);
      expect(viaCookie.data).toEqual({ signedOut: true });
      if (junk) {
        const viaBody = await call("auth.signOut", { refreshTransport: "body", refreshToken: junk });
        expect(viaBody.status).toBe(200);
        expect(viaBody.data).toEqual({ signedOut: true });
      }
    }
    expect((await sessionRows(uid)).map((s) => s.revokedAt)).toEqual([null]);
    expect((await call("auth.refresh", {}, { cookie })).status).toBe(200);
  });

  it("ends only the session it names — another device stays signed in", async () => {
    const { loginName, cookie: laptop } = await signUp();
    const phone = cookieFrom(await call("auth.signIn", { loginName, password: PASSWORD }));
    await call("auth.signOut", {}, { cookie: laptop });
    expect((await call("auth.refresh", {}, { cookie: laptop })).status).toBe(401);
    expect((await call("auth.refresh", {}, { cookie: phone })).status).toBe(200);
  });

  it("works with the body transport", async () => {
    const { loginName } = await signUp();
    const signedIn = await call("auth.signIn", { loginName, password: PASSWORD, refreshTransport: "body" });
    const token = signedIn.data.refreshToken as string;
    const out = await call("auth.signOut", { refreshTransport: "body", refreshToken: token });
    expect(out.data).toEqual({ signedOut: true });
    expect(out.setCookie).toEqual([]);
    expect((await call("auth.refresh", { refreshTransport: "body", refreshToken: token })).status).toBe(401);
  });

  it("is always 'you are signed out' — twice, with junk, or with nothing", async () => {
    const { cookie } = await signUp();
    for (const presented of [cookie, cookie, `${COOKIE}=junk`, undefined]) {
      const out = await call("auth.signOut", {}, presented ? { cookie: presented } : {});
      expect(out.status).toBe(200);
      expect(out.data).toEqual({ signedOut: true });
    }
  });
});

describe("a bad access token is an anonymous request, never an error", () => {
  it("expired, tampered, signed by another key, or plain junk: 401 on an authed call, and public calls still work", async () => {
    const { uid, accessToken } = await signUp();
    const key = createPrivateKey(readFileSync(env.keyFile));

    const expired = signAccessToken(uid, key, Date.now() - 2 * 3600_000).token;
    const [header, payload, signature] = accessToken.split(".") as [string, string, string];
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    const tampered = `${header}.${Buffer.from(JSON.stringify({ ...claims, sub: "l_ffffffffffffffffffffffffffffffff" })).toString("base64url")}.${signature}`;
    const otherKey = signAccessToken(uid, (await import("node:crypto")).generateKeyPairSync("ed25519").privateKey, Date.now()).token;

    logged.length = 0;
    for (const bearer of [expired, tampered, otherKey, "junk", `${header}.${payload}.`]) {
      const authed = await call("authedPing", {}, { bearer });
      expect(authed.status).toBe(401);
      expect(authed.error!.data.code).toBe("UNAUTHORIZED");
      const open = await call("ping", {}, { bearer });
      expect(open.status).toBe(200);
      expect(open.data.ok).toBe(true);
    }
    // Control: the untouched token is fine.
    expect((await call("authedPing", {}, { bearer: accessToken })).status).toBe(200);

    // Each refusal is logged with its reason — and never with the token.
    const reasons = logged.filter((l) => l.msg === "invalid access token").map((l) => l.reason);
    expect(new Set(reasons)).toEqual(new Set(["expired", "bad-signature", "malformed"]));
    expect(JSON.stringify(logged)).not.toContain(signature);
  });

  it("a token outlives sign-out by design (it is not checked against the database) — but only until it expires", async () => {
    // Documented behaviour, pinned so a change to it is a decision: the 1-hour
    // access token is stateless, like a Firebase ID token.
    const { accessToken, cookie } = await signUp();
    await call("auth.signOut", {}, { cookie });
    expect((await call("authedPing", {}, { bearer: accessToken })).status).toBe(200);
  });
});

describe("account deletion", () => {
  it("removes the built-in account and every session, and a repeat is still success", async () => {
    const { uid, loginName, accessToken, cookie } = await signUp();
    const phone = cookieFrom(await call("auth.signIn", { loginName, password: PASSWORD }));
    const displayName = `Gone ${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    await call("player.bootstrap", { displayName }, { bearer: accessToken });
    expect(await sessionRows(uid)).toHaveLength(2);

    const deleted = await call("account.deleteAccount", { confirmText: displayName }, { bearer: accessToken });
    expect(deleted.status).toBe(200);
    expect(deleted.data).toEqual({ deleted: true });

    expect(await accountRows(uid)).toHaveLength(0);
    expect(await sessionRows(uid)).toHaveLength(0);
    const [user] = await db.select().from(users).where(eq(users.id, uid));
    expect(user!.displayName).toBe(DELETED_ACCOUNT_NAME);

    // Nothing signs in or refreshes any more — with the generic answers.
    expect((await call("auth.signIn", { loginName, password: PASSWORD })).error!.message).toBe("Wrong login name or password.");
    expect((await call("auth.refresh", {}, { cookie })).status).toBe(401);
    expect((await call("auth.refresh", {}, { cookie: phone })).status).toBe(401);

    // "Already deleted" is success (the purge reads auth/user-not-found as done).
    const again = await call("account.deleteAccount", { confirmText: "DELETE" }, { bearer: accessToken });
    expect(again.status).toBe(200);
    expect(again.data).toEqual({ deleted: true });

    // The login name is free again.
    expect((await call("auth.signUp", { loginName, password: PASSWORD })).status).toBe(200);
  });

  it("the verifier's deleteUser rejects with auth/user-not-found when there is no such account", async () => {
    const ctx = await buildCreateContext({ db, log: app.log })({ req: { headers: {} }, path: "x" });
    await expect(ctx.authAdmin.deleteUser("l_00000000000000000000000000000000")).rejects.toMatchObject({ code: "auth/user-not-found" });
  });

  it("the database deletes sessions with their account even if code forgets to", async () => {
    const { uid } = await signUp();
    await db.delete(localAccounts).where(eq(localAccounts.uid, uid));
    expect(await sessionRows(uid)).toHaveLength(0);
  });
});

describe("the tables refuse what the code should never write", () => {
  const goodHash = "$scrypt$ln=15,r=8,p=3$c2FsdHNhbHRzYWx0c2FsdA$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g";
  const uid = () => `l_${randomUUID().replace(/-/g, "")}`;
  const insert = (row: Partial<typeof localAccounts.$inferInsert>) =>
    db.insert(localAccounts).values({ uid: uid(), loginName: uniqueLogin("chk"), passwordHash: goodHash, ...row });

  it("accepts a well-formed row (control)", async () => {
    await expect(insert({})).resolves.toBeDefined();
  });

  it.each([
    ["an upper-case login name", { loginName: "MixedCase" }],
    ["a login name with a space", { loginName: "two words" }],
    ["a login name that is too short", { loginName: "ab" }],
    ["a plain-text password", { passwordHash: "hunter2-in-the-clear" }],
    ["a uid without the l_ prefix", { uid: "abcdefghijklmnopqrstuvwxyz12" }],
    ["a negative failed-attempt count", { failedAttempts: -1 }],
    ["a verified flag with no email", { emailVerified: true }],
  ])("refuses %s", async (_what, row) => {
    await expect(insert(row)).rejects.toThrow();
  });

  it("refuses a second account with the same login name", async () => {
    const loginName = uniqueLogin("dup");
    await insert({ loginName });
    await expect(insert({ loginName })).rejects.toThrow();
  });

  it("refuses a session whose stored token is not a SHA-256 hash, or that has no account", async () => {
    const { uid: owner } = await signUp();
    const expiresAt = new Date(Date.now() + 86_400_000);
    await expect(
      db.insert(authSessions).values({ uid: owner, refreshTokenHash: "the-token-itself", expiresAt, clientFamily: "other" })
    ).rejects.toThrow();
    await expect(
      db.insert(authSessions).values({ uid: uid(), refreshTokenHash: "a".repeat(64), expiresAt, clientFamily: "other" })
    ).rejects.toThrow();
  });
});

describe("what local mode never does", () => {
  it("logs no App Check observation, and no password or token, across everything above", () => {
    expect(logged.some((l) => l.msg === APPCHECK_LOG_MSG)).toBe(false);
    const everything = JSON.stringify(logged);
    expect(everything).not.toContain(PASSWORD);
    expect(everything).not.toContain("bbs_refresh=");
  });

  it("never loads firebase-admin (load markers + Node's module cache, with a control)", () => {
    expect(marker.firebaseLoads).toEqual([]);

    const loadedFiles = Object.keys(createRequire(import.meta.url).cache);
    // Control: this cache does show what this process loaded.
    expect(loadedFiles.some((f) => f.includes("/node_modules/fastify/"))).toBe(true);
    expect(loadedFiles.filter((f) => /\/node_modules\/(firebase-admin|@firebase|google-auth-library)\//.test(f))).toEqual([]);
  });
});
