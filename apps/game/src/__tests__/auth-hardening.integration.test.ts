/**
 * Accounts hardening end to end (AUTH_MODE=local) — lockout, changing a
 * password, reset codes, the console's accounts desk, the immediate cutoff of
 * access tokens, and housekeeping. Same harness as
 * auth-local.integration.test.ts: real HTTP, the real request-context function,
 * real Postgres, a signing key this process generates.
 *
 * Two things keep it fast without stubbing anything that matters:
 *   - Most accounts are inserted with a password hash made at a tiny scrypt
 *     cost. Verification reads the cost from the stored hash, so the code under
 *     test is unchanged; only the half second is gone. Where the cost itself is
 *     the point (a new hash must be written at TODAY's cost) the test says so.
 *   - Lockout timing is driven through the repo's `now` argument, so "fifteen
 *     minutes later" is a number, not a wait.
 *
 * `hashPassword` and `verifyPassword` are pass-through spies: a test can see
 * THAT a hash was spent, and against what, without timing anything.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import postgres from "postgres";
import { fastifyTRPCPlugin } from "@trpc/server/adapters/fastify";
import { and, eq, sql } from "drizzle-orm";
import { adminUsers, auditLog, authResetCodes, authSessions, createDb, localAccounts, users, type Db } from "@bbs/db";
import type { AdminRole } from "@bbs/contracts";
import { LOCAL_AUTH_RETENTION_MS, pruneLocalAuth } from "@bbs/jobs";

// Decided BEFORE any import below runs: the mode is read when auth.ts loads.
const env = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const keyFile = join(mkdtempSync(join(tmpdir(), "bbs-auth-hardening-")), "secrets", "auth-signing-key.pem");
  process.env.AUTH_MODE = "local";
  process.env.AUTH_SIGNING_KEY_FILE = keyFile;
  delete process.env.FIREBASE_PROJECT_ID;
  delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
  return { keyFile };
});

// Pass-through spies: the real functions run; a test can count their calls.
vi.mock("../auth/password.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../auth/password.js")>();
  return { ...real, hashPassword: vi.fn(real.hashPassword), verifyPassword: vi.fn(real.verifyPassword) };
});

import { accessCutoffs } from "../auth/accessCutoff.js";
import { LOCKOUT_FORGET_MS, LOCKOUT_THRESHOLD, lockoutSeconds } from "../auth/lockout.js";
import { hashPassword, verifyPassword } from "../auth/password.js";
import { RESET_CODE_MAX_ATTEMPTS, hashResetCode, normalizeResetCode } from "../auth/resetCode.js";
import { buildCreateContext } from "../context.js";
import { REVOCATIONS_CHANNEL } from "../live.js";
import { registerRateLimit } from "../ratelimit.js";
import { LocalAuthError, changePassword, hydrateAccessCutoffs, redeemResetCode, signInWithPassword } from "../repos/localAccounts.js";
import { appRouter } from "../router.js";
import { MAX_BATCH_SIZE, buildOnError } from "../transport.js";

const realPassword = await vi.importActual<typeof import("../auth/password.js")>("../auth/password.js");

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
const COOKIE = "bbs_refresh";

let db: Db;
let app: FastifyInstance;
let base = "";

/** Every log line the server writes, through Fastify's real logger. */
const logged: Array<Record<string, unknown> & { msg?: string }> = [];
const logStream = { write: (line: string) => void logged.push(JSON.parse(line)) };

vi.setConfig({ testTimeout: 60_000 });

async function buildServer(opts: { rateLimited: boolean }): Promise<FastifyInstance> {
  const server = Fastify({ logger: { level: "info", stream: logStream }, maxParamLength: 5000 });
  // The production order: limiter first, then the tRPC plugin.
  if (opts.rateLimited) await registerRateLimit(server);
  await server.register(fastifyTRPCPlugin, {
    prefix: "/trpc",
    trpcOptions: {
      router: appRouter,
      createContext: buildCreateContext({ db, log: server.log }),
      allowMethodOverride: true,
      maxBatchSize: MAX_BATCH_SIZE,
      onError: buildOnError(server.log),
    },
  });
  await server.listen({ port: 0, host: "127.0.0.1" });
  return server;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  // No rate limiter on the main server (as in auth-local.integration.test.ts):
  // every test here comes from 127.0.0.1. The limiter has its own server below.
  app = await buildServer({ rateLimited: false });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  await seedConsole();
});

afterAll(async () => {
  await app?.close();
  rmSync(dirname(dirname(env.keyFile)), { recursive: true, force: true });
});

// ── helpers ────────────────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

interface Reply<T = Json> {
  status: number;
  data: T;
  error: { message: string; data: { code: string; httpStatus: number } } | undefined;
  setCookie: string[];
  headers: Headers;
}

/** One tRPC call over HTTP, as any client would make it. */
async function call<T = Json>(
  path: string,
  input?: unknown,
  opts: { bearer?: string; cookie?: string; headers?: Record<string, string>; base?: string } = {}
): Promise<Reply<T>> {
  const res = await fetch(`${opts.base ?? base}/trpc/${path}`, {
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
  return { status: res.status, data: body.result?.data as T, error: body.error, setCookie: res.headers.getSetCookie(), headers: res.headers };
}

function cookieFrom(reply: Reply): string {
  const header = reply.setCookie.find((c) => c.startsWith(`${COOKIE}=`));
  if (!header) throw new Error(`no ${COOKIE} cookie in ${JSON.stringify(reply.setCookie)}`);
  return header.split(";")[0]!;
}

const uniqueLogin = (prefix = "pilot") => `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
const PASSWORD = "correct horse battery staple";
const NEW_PASSWORD = "a different long passphrase";
const WRONG = "not the right password";
const BAD_CREDENTIALS = { status: 401, code: "UNAUTHORIZED", message: "Wrong login name or password." };
const RESET_INVALID = {
  status: 401,
  code: "UNAUTHORIZED",
  message: "That reset code does not work for this login name. Ask the sysop for a new one.",
};

/** What a caller can observe of a refusal. */
const seen = (r: Reply) => ({ status: r.status, code: r.error?.data.code, message: r.error?.message, setCookie: r.setCookie });

/** A tiny scrypt cost: the stored hash carries it, so verification is fast and otherwise identical. */
const CHEAP = { ln: 4, r: 8, p: 1 };

/** An account inserted directly, with a cheap hash of `password`. */
async function cheapAccount(password = PASSWORD, loginName = uniqueLogin()) {
  const uid = `l_${randomBytes(16).toString("hex")}`;
  const passwordHash = await realPassword.hashPassword(password, randomBytes(16), CHEAP);
  await db.insert(localAccounts).values({ uid, loginName, passwordHash });
  return { uid, loginName, password, passwordHash };
}

/** A cheap account, signed in over HTTP (cookie transport). */
async function signedIn(password = PASSWORD) {
  const account = await cheapAccount(password);
  const reply = await call("auth.signIn", { loginName: account.loginName, password });
  expect(reply.status).toBe(200);
  return { ...account, accessToken: reply.data.accessToken as string, cookie: cookieFrom(reply) };
}

const accountRow = async (uid: string) => (await db.select().from(localAccounts).where(eq(localAccounts.uid, uid)))[0]!;
const sessionRows = (uid: string) => db.select().from(authSessions).where(eq(authSessions.uid, uid));
const liveSessions = async (uid: string) => (await sessionRows(uid)).filter((s) => s.revokedAt === null);
const codeRows = (uid: string) => db.select().from(authResetCodes).where(eq(authResetCodes.uid, uid));
const auditRows = (uid: string, action: string) =>
  db.select().from(auditLog).where(and(eq(auditLog.targetId, uid), eq(auditLog.action, action)));

const signIn = (loginName: string, password: string, now: Date) =>
  signInWithPassword(db, { loginName, password, clientFamily: "other", now });
const failure = (p: Promise<unknown>) => p.then(() => null, (err: unknown) => (err instanceof LocalAuthError ? err.code : err));

/** The console roster used throughout: one user per role, each a built-in account. */
const consoleUsers = {} as Record<AdminRole | "owner2" | "admin2", Awaited<ReturnType<typeof signedIn>>>;
async function consoleUser(role: AdminRole) {
  const user = await signedIn();
  // admin_users references users: the row player.bootstrap would have made.
  await db.insert(users).values({ id: user.uid, displayName: `Console ${randomUUID().replace(/-/g, "").slice(0, 8)}` });
  await db.insert(adminUsers).values({ userId: user.uid, role, createdBy: "test" });
  return user;
}
async function seedConsole() {
  consoleUsers.owner = await consoleUser("owner");
  consoleUsers.owner2 = await consoleUser("owner");
  consoleUsers.admin = await consoleUser("admin");
  consoleUsers.admin2 = await consoleUser("admin");
  consoleUsers.moderator = await consoleUser("moderator");
  consoleUsers.viewer = await consoleUser("viewer");
}
const as = (who: keyof typeof consoleUsers) => ({ bearer: consoleUsers[who].accessToken });

/** Issue a reset code as the owner; returns the code as the sysop would read it out. */
async function issueCode(uid: string, who: keyof typeof consoleUsers = "owner") {
  const reply = await call("admin.accounts.issueResetCode", { uid }, as(who));
  expect(reply.status).toBe(200);
  return reply.data.code as string;
}

// ── lockout ────────────────────────────────────────────────────────────────

describe("lockout with back-off", () => {
  it("walks the documented ladder: the database applies exactly what lockout.ts says", async () => {
    const { uid, loginName } = await cheapAccount();
    let now = new Date("2030-01-01T00:00:00Z");
    for (let attempt = 1; attempt <= 12; attempt++) {
      expect(await failure(signIn(loginName, WRONG, now))).toBe("BAD_CREDENTIALS");
      const row = await accountRow(uid);
      expect(row.failedAttempts).toBe(attempt);
      const seconds = lockoutSeconds(attempt);
      if (seconds === 0) {
        expect(row.lockedUntil).toBeNull();
      } else {
        expect(row.lockedUntil!.getTime() - now.getTime()).toBe(seconds * 1000);
        // The next attempt is made the moment the lock ends.
        now = row.lockedUntil!;
      }
    }
    // Twelve attempts: four free, then 30 s, 1, 2, 4, 8 min and 15 min three times.
    expect(now.getTime() - new Date("2030-01-01T00:00:00Z").getTime()).toBe((30 + 60 + 120 + 240 + 480 + 900 + 900 + 900) * 1000);
  });

  it("engages at the fifth wrong password and releases when its window ends", async () => {
    const { uid, loginName } = await cheapAccount();
    const t0 = new Date("2030-02-01T00:00:00Z");
    for (let i = 0; i < LOCKOUT_THRESHOLD - 1; i++) await failure(signIn(loginName, WRONG, t0));
    expect((await accountRow(uid)).lockedUntil).toBeNull();
    // Up to here the right password still works — and a success resets the count.
    await signIn(loginName, PASSWORD, t0);
    expect(await accountRow(uid)).toMatchObject({ failedAttempts: 0, lockedUntil: null });

    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) await failure(signIn(loginName, WRONG, t0));
    const locked = await accountRow(uid);
    expect(locked.failedAttempts).toBe(5);
    expect(locked.lockedUntil).toEqual(new Date(t0.getTime() + 30_000));

    // One millisecond before the window ends: still locked. At its end: open.
    expect(await failure(signIn(loginName, PASSWORD, new Date(t0.getTime() + 29_999)))).toBe("BAD_CREDENTIALS");
    const session = await signIn(loginName, PASSWORD, new Date(t0.getTime() + 30_000));
    expect(session.uid).toBe(uid);
    expect(await accountRow(uid)).toMatchObject({ failedAttempts: 0, lockedUntil: null });
  });

  it("the RIGHT password during a lock window fails, and neither counts nor extends the lock", async () => {
    const { uid, loginName, passwordHash } = await cheapAccount();
    const t0 = new Date("2030-03-01T00:00:00Z");
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) await failure(signIn(loginName, WRONG, t0));
    const before = await accountRow(uid);
    const sessionsBefore = (await sessionRows(uid)).length;

    const spy = vi.mocked(verifyPassword);
    spy.mockClear();
    for (const password of [PASSWORD, WRONG, PASSWORD]) {
      expect(await failure(signIn(loginName, password, new Date(t0.getTime() + 10_000)))).toBe("BAD_CREDENTIALS");
    }
    const after = await accountRow(uid);
    expect(after.failedAttempts).toBe(before.failedAttempts);
    expect(after.lockedUntil).toEqual(before.lockedUntil);
    expect((await sessionRows(uid)).length).toBe(sessionsBefore);

    // A hash was still spent each time, against the account's OWN hash — the
    // same work as a wrong password, so the lock does not show in the timing.
    expect(spy).toHaveBeenCalledTimes(3);
    for (const [, against] of spy.mock.calls) expect(against).toBe(passwordHash);
    // …and the right password really did match; it was refused anyway.
    expect(await spy.mock.results[0]!.value).toBe(true);
  });

  it("a locked account is INDISTINGUISHABLE from a wrong password and from an unknown login, over HTTP", async () => {
    const { uid, loginName } = await cheapAccount();
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) await call("auth.signIn", { loginName, password: WRONG });
    expect((await accountRow(uid)).lockedUntil!.getTime()).toBeGreaterThan(Date.now());

    const other = await cheapAccount();
    const lockedRight = await call("auth.signIn", { loginName, password: PASSWORD });
    const lockedWrong = await call("auth.signIn", { loginName, password: WRONG });
    const plainWrong = await call("auth.signIn", { loginName: other.loginName, password: WRONG });
    const unknown = await call("auth.signIn", { loginName: uniqueLogin("ghost"), password: PASSWORD });
    for (const reply of [lockedRight, lockedWrong, plainWrong, unknown]) {
      expect(seen(reply)).toEqual({ ...BAD_CREDENTIALS, setCookie: [] });
      expect(reply.headers.get("retry-after")).toBeNull();
    }

    // Time passes (the window is moved into the past): the right password works again.
    await db.update(localAccounts).set({ lockedUntil: new Date(Date.now() - 1000) }).where(eq(localAccounts.uid, uid));
    expect((await call("auth.signIn", { loginName, password: PASSWORD })).status).toBe(200);
    expect(await accountRow(uid)).toMatchObject({ failedAttempts: 0, lockedUntil: null });
  });

  it("concurrent wrong passwords are each counted — none lost — and stop being checked once the lock is set", async () => {
    const t0 = new Date("2030-04-01T00:00:00Z");
    // Below the threshold: four at once are four.
    const few = await cheapAccount();
    const fewResults = await Promise.all(Array.from({ length: 4 }, () => failure(signIn(few.loginName, WRONG, t0))));
    expect(fewResults).toEqual(Array(4).fill("BAD_CREDENTIALS"));
    expect(await accountRow(few.uid)).toMatchObject({ failedAttempts: 4, lockedUntil: null });

    // Twelve at once: the first five to arrive are counted and checked, the
    // fifth sets the lock, and the other seven are turned away uncounted —
    // exactly five, never four (a lost update) and never twelve.
    const many = await cheapAccount();
    const spy = vi.mocked(verifyPassword);
    spy.mockClear();
    const results = await Promise.all(Array.from({ length: 12 }, () => failure(signIn(many.loginName, WRONG, t0))));
    expect(results).toEqual(Array(12).fill("BAD_CREDENTIALS"));
    const row = await accountRow(many.uid);
    expect(row.failedAttempts).toBe(5);
    expect(row.lockedUntil).toEqual(new Date(t0.getTime() + 30_000));
    // Every one of the twelve still cost a hash.
    expect(spy).toHaveBeenCalledTimes(12);

    // And with the lock set, the right password arriving in a second wave is refused too.
    const second = await Promise.all([PASSWORD, WRONG, PASSWORD].map((p) => failure(signIn(many.loginName, p, new Date(t0.getTime() + 5_000)))));
    expect(second).toEqual(Array(3).fill("BAD_CREDENTIALS"));
    expect(await accountRow(many.uid)).toMatchObject({ failedAttempts: 5, lockedUntil: row.lockedUntil });
    expect(await sessionRows(many.uid)).toHaveLength(0);
  });

  it("a lock that ended more than an hour ago is forgotten; one that ended more recently is not", async () => {
    const { uid, loginName } = await cheapAccount();
    const t0 = new Date("2030-05-01T00:00:00Z");
    for (let i = 0; i < 6; i++) {
      const row = await accountRow(uid);
      await failure(signIn(loginName, WRONG, row.lockedUntil ?? t0));
    }
    const sixth = await accountRow(uid);
    expect(sixth.failedAttempts).toBe(6);

    // 59 minutes after the lock ended: the count carries on (attempt 7 = 2 min).
    const soon = new Date(sixth.lockedUntil!.getTime() + LOCKOUT_FORGET_MS - 60_000);
    await failure(signIn(loginName, WRONG, soon));
    const seventh = await accountRow(uid);
    expect(seventh.failedAttempts).toBe(7);
    expect(seventh.lockedUntil).toEqual(new Date(soon.getTime() + 120_000));

    // 61 minutes after THAT lock ended: this wrong password is attempt 1 again.
    const later = new Date(seventh.lockedUntil!.getTime() + LOCKOUT_FORGET_MS + 60_000);
    await failure(signIn(loginName, WRONG, later));
    expect(await accountRow(uid)).toMatchObject({ failedAttempts: 1, lockedUntil: null });
  });

  it("an unknown login writes nothing anywhere", async () => {
    const ghost = uniqueLogin("ghost");
    expect(await failure(signIn(ghost, WRONG, new Date()))).toBe("BAD_CREDENTIALS");
    expect(await db.select().from(localAccounts).where(eq(localAccounts.loginName, ghost))).toEqual([]);
  });

  it("a sign-in with the OLD password cannot slip a session in beside a password change that lands meanwhile", async () => {
    const { uid, loginName } = await cheapAccount();
    const replacement = await realPassword.hashPassword(NEW_PASSWORD, randomBytes(16), CHEAP);
    // While the sign-in is "hashing", the password is changed underneath it.
    vi.mocked(verifyPassword).mockImplementationOnce(async (password, stored) => {
      const matches = await realPassword.verifyPassword(password, stored);
      await db.update(localAccounts).set({ passwordHash: replacement }).where(eq(localAccounts.uid, uid));
      return matches;
    });
    expect(await failure(signIn(loginName, PASSWORD, new Date()))).toBe("BAD_CREDENTIALS");
    expect(await sessionRows(uid)).toHaveLength(0);
    // The new password signs in; the old one is simply wrong now.
    expect((await signIn(loginName, NEW_PASSWORD, new Date())).uid).toBe(uid);
  });

  it("…nor beside the account being disabled meanwhile", async () => {
    const { uid, loginName } = await cheapAccount();
    vi.mocked(verifyPassword).mockImplementationOnce(async (password, stored) => {
      const matches = await realPassword.verifyPassword(password, stored);
      await db.update(localAccounts).set({ disabledAt: new Date() }).where(eq(localAccounts.uid, uid));
      return matches;
    });
    expect(await failure(signIn(loginName, PASSWORD, new Date()))).toBe("ACCOUNT_DISABLED");
    expect(await sessionRows(uid)).toHaveLength(0);
  });
});

// ── the hash gate ──────────────────────────────────────────────────────────

describe("the hash gate, on the wire", () => {
  it("when too many sign-ins are already waiting, the next is refused at once as 'busy' — and nothing is counted against its account", async () => {
    const victim = await cheapAccount();
    // Warm the decoy hash, so the sign-ins below reach the (stalled) check at once.
    await call("auth.signIn", { loginName: uniqueLogin("ghost"), password: WRONG });

    // Every password check now hangs until released: 2 run, 16 wait.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const spy = vi.mocked(verifyPassword);
    spy.mockClear();
    spy.mockImplementation(async (password, stored) => {
      await held;
      return realPassword.verifyPassword(password, stored);
    });
    try {
      // 24 arrive: 2 run, 16 wait, and the other 6 are turned away at once.
      // Waiting for those 6 answers is how the test knows the queue is full,
      // however slow the machine.
      let turnedAway = 0;
      const flood = Array.from({ length: 24 }, () =>
        call("auth.signIn", { loginName: uniqueLogin("ghost"), password: WRONG }).then((reply) => {
          if (reply.status === 429) turnedAway += 1;
          return reply;
        })
      );
      await vi.waitFor(() => expect(turnedAway).toBe(6), { timeout: 30_000, interval: 50 });
      expect(spy).toHaveBeenCalledTimes(2);

      const refused = await call("auth.signIn", { loginName: victim.loginName, password: PASSWORD });
      expect(seen(refused)).toEqual({
        status: 429,
        code: "TOO_MANY_REQUESTS",
        message: "The server is busy signing people in. Try again in a moment.",
        setCookie: [],
      });
      // Refused before the attempt was counted or checked.
      expect(await accountRow(victim.uid)).toMatchObject({ failedAttempts: 0, lockedUntil: null });
      expect(spy).toHaveBeenCalledTimes(2);

      release();
      const answers = (await Promise.all(flood)).map((reply) => reply.status).sort();
      // The 18 that got in were each checked; the 6 were never more than "busy".
      expect(answers).toEqual([...Array(18).fill(401), ...Array(6).fill(429)]);
    } finally {
      release();
      spy.mockImplementation(realPassword.verifyPassword);
    }
    // The gate has drained: signing in works again.
    expect((await call("auth.signIn", { loginName: victim.loginName, password: PASSWORD })).status).toBe(200);
  });
});

// ── changing a password ────────────────────────────────────────────────────

describe("auth.changePassword", () => {
  it("needs a signed-in caller", async () => {
    const reply = await call("auth.changePassword", { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(reply.status).toBe(401);
    expect(reply.error!.data.code).toBe("UNAUTHORIZED");
  });

  it("changes the password, ends EVERY other session, and re-issues the caller's", async () => {
    const me = await signedIn();
    const phone = cookieFrom(await call("auth.signIn", { loginName: me.loginName, password: PASSWORD }));
    const before = await accountRow(me.uid);
    expect(await liveSessions(me.uid)).toHaveLength(2);

    const reply = await call("auth.changePassword", { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, { bearer: me.accessToken, cookie: me.cookie });
    expect(reply.status).toBe(200);
    expect(reply.data.uid).toBe(me.uid);
    expect(reply.data.loginName).toBe(me.loginName);
    expect(reply.data.refreshToken).toBeNull(); // cookie transport
    const newCookie = cookieFrom(reply);
    const newAccess = reply.data.accessToken as string;

    // The stored hash is new, made at TODAY's cost (the account's old hash was
    // a cheap one), and the change is dated.
    const after = await accountRow(me.uid);
    expect(after.passwordHash).not.toBe(before.passwordHash);
    expect(after.passwordHash.startsWith("$scrypt$ln=15,r=8,p=3$")).toBe(true);
    expect(after.passwordChangedAt.getTime()).toBeGreaterThan(before.passwordChangedAt.getTime());

    // Exactly one live session: the new one. Both old refresh tokens are dead.
    expect(await liveSessions(me.uid)).toHaveLength(1);
    expect((await call("auth.refresh", {}, { cookie: phone })).status).toBe(401);
    expect((await call("auth.refresh", {}, { cookie: me.cookie })).status).toBe(401);

    // Access tokens issued before the change are refused AT ONCE; the new one
    // works at once — in the very same second.
    expect((await call("authedPing", {}, { bearer: me.accessToken })).status).toBe(401);
    expect((await call("authedPing", {}, { bearer: newAccess })).data.uid).toBe(me.uid);
    expect((await call("auth.refresh", {}, { cookie: newCookie })).status).toBe(200);

    // Old password out, new password in.
    expect(seen(await call("auth.signIn", { loginName: me.loginName, password: PASSWORD }))).toMatchObject(BAD_CREDENTIALS);
    expect((await call("auth.signIn", { loginName: me.loginName, password: NEW_PASSWORD })).status).toBe(200);
  });

  it("with the body transport the new refresh token comes back in the body and no cookie is set", async () => {
    const me = await signedIn();
    const reply = await call(
      "auth.changePassword",
      { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, refreshTransport: "body" },
      { bearer: me.accessToken }
    );
    expect(reply.status).toBe(200);
    expect(reply.setCookie).toEqual([]);
    const refreshed = await call("auth.refresh", { refreshTransport: "body", refreshToken: reply.data.refreshToken });
    expect(refreshed.status).toBe(200);
  });

  it("a wrong current password is refused, changes nothing, and counts towards the lockout", async () => {
    const me = await signedIn();
    const before = await accountRow(me.uid);
    const reply = await call("auth.changePassword", { currentPassword: WRONG, newPassword: NEW_PASSWORD }, { bearer: me.accessToken });
    expect(seen(reply)).toEqual({ status: 403, code: "FORBIDDEN", message: "That is not your current password.", setCookie: [] });
    const after = await accountRow(me.uid);
    expect(after.passwordHash).toBe(before.passwordHash);
    expect(after.failedAttempts).toBe(1);
    expect(await liveSessions(me.uid)).toHaveLength(1);
    expect((await call("authedPing", {}, { bearer: me.accessToken })).status).toBe(200);
  });

  it("a stolen access token cannot guess the current password quickly: the fifth wrong one locks, and then the RIGHT one is the same refusal", async () => {
    const me = await signedIn();
    const now = new Date("2030-06-01T00:00:00Z");
    const attempt = (currentPassword: string, at: Date) =>
      failure(changePassword(db, { uid: me.uid, currentPassword, newPassword: NEW_PASSWORD, clientFamily: "other", now: at }));
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) expect(await attempt(WRONG, now)).toBe("BAD_CREDENTIALS");
    expect((await accountRow(me.uid)).lockedUntil).toEqual(new Date(now.getTime() + 30_000));
    expect(await attempt(PASSWORD, new Date(now.getTime() + 1000))).toBe("BAD_CREDENTIALS");
    expect((await accountRow(me.uid)).passwordHash).toBe(me.passwordHash);
    // After the window the right one works, and clears the count.
    const session = await changePassword(db, {
      uid: me.uid,
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
      clientFamily: "other",
      now: new Date(now.getTime() + 30_000),
    });
    expect(session.uid).toBe(me.uid);
    expect(await accountRow(me.uid)).toMatchObject({ failedAttempts: 0, lockedUntil: null });
  });

  it.each(["short", "x".repeat(201)])("applies the sign-up password rule to the new password (%j is refused, nothing changes)", async (newPassword) => {
    const me = await signedIn();
    const spy = vi.mocked(verifyPassword);
    spy.mockClear();
    const reply = await call("auth.changePassword", { currentPassword: PASSWORD, newPassword }, { bearer: me.accessToken });
    expect(reply.status).toBe(400);
    expect(reply.error!.message).toBe("Password must be 10-200 characters.");
    // Refused before the current password was even checked.
    expect(spy).not.toHaveBeenCalled();
    expect((await accountRow(me.uid)).passwordHash).toBe(me.passwordHash);
  });

  it("a disabled account cannot change its password", async () => {
    const me = await signedIn();
    await db.update(localAccounts).set({ disabledAt: new Date() }).where(eq(localAccounts.uid, me.uid));
    const reply = await call("auth.changePassword", { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, { bearer: me.accessToken });
    expect(reply.status).toBe(403);
    expect(reply.error!.message).toBe("This account has been disabled.");
    expect((await accountRow(me.uid)).passwordHash).toBe(me.passwordHash);
  });

  it("voids a reset code that was still waiting", async () => {
    const me = await signedIn();
    const code = await issueCode(me.uid);
    expect(await codeRows(me.uid)).toHaveLength(1);
    expect((await call("auth.changePassword", { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, { bearer: me.accessToken })).status).toBe(200);
    expect(await codeRows(me.uid)).toHaveLength(0);
    expect(seen(await call("auth.redeemResetCode", { loginName: me.loginName, code, newPassword: "yet another passphrase" }))).toMatchObject(RESET_INVALID);
  });
});

// ── reset codes ────────────────────────────────────────────────────────────

describe("reset codes", () => {
  it("happy path: the sysop issues a code, the player trades it for a new password", async () => {
    const player = await signedIn();
    // The player is also locked out, as someone who forgot a password would be.
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) await call("auth.signIn", { loginName: player.loginName, password: WRONG });
    expect((await accountRow(player.uid)).lockedUntil).not.toBeNull();

    const issued = await call("admin.accounts.issueResetCode", { uid: player.uid }, as("owner"));
    expect(issued.status).toBe(200);
    expect(issued.data.loginName).toBe(player.loginName);
    const code = issued.data.code as string;
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
    // A day, give or take the time this test took to get here.
    expect(new Date(issued.data.expiresAt).getTime() - Date.now()).toBeGreaterThan(24 * 3600_000 - 60_000);
    expect(new Date(issued.data.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(24 * 3600_000);

    // Issuing changes nothing yet: the session still refreshes.
    expect(await liveSessions(player.uid)).toHaveLength(1);

    // Typed the way a person types: lower case, spaces for dashes, padded.
    const typed = ` ${code.toLowerCase().replace(/-/g, " ")} `;
    const redeemed = await call("auth.redeemResetCode", { loginName: player.loginName.toUpperCase(), code: typed, newPassword: NEW_PASSWORD });
    expect(redeemed.status).toBe(200);
    expect(redeemed.data).toEqual({ passwordChanged: true });

    const row = await accountRow(player.uid);
    expect(row.passwordHash.startsWith("$scrypt$ln=15,r=8,p=3$")).toBe(true);
    expect(row).toMatchObject({ failedAttempts: 0, lockedUntil: null });
    const [codeRow] = await codeRows(player.uid);
    expect(codeRow!.usedAt).not.toBeNull();

    // Every session ended, the old access token refused at once, no session handed out.
    expect(await liveSessions(player.uid)).toHaveLength(0);
    expect((await call("auth.refresh", {}, { cookie: player.cookie })).status).toBe(401);
    expect((await call("authedPing", {}, { bearer: player.accessToken })).status).toBe(401);
    expect(redeemed.data.accessToken).toBeUndefined();

    expect(seen(await call("auth.signIn", { loginName: player.loginName, password: PASSWORD }))).toMatchObject(BAD_CREDENTIALS);
    // Signing in straight afterwards works, and so does the token it returns.
    const back = await call("auth.signIn", { loginName: player.loginName, password: NEW_PASSWORD });
    expect(back.status).toBe(200);
    expect((await call("authedPing", {}, { bearer: back.data.accessToken })).data.uid).toBe(player.uid);
  });

  it("the code is stored only as a hash, and is in no log line and no audit row", async () => {
    const player = await cheapAccount();
    const mark = logged.length;
    const code = await issueCode(player.uid);
    const [row] = await codeRows(player.uid);
    const canonical = normalizeResetCode(code)!;
    expect(row!.codeHash).toBe(createHash("sha256").update(canonical).digest("hex"));
    expect(row!.codeHash).toBe(hashResetCode(canonical));
    expect(row!.issuedBy).toBe(consoleUsers.owner.uid);
    expect(JSON.stringify(row)).not.toContain(canonical);

    const [audit] = await auditRows(player.uid, "accounts.issueResetCode");
    expect(audit).toMatchObject({ actorUserId: consoleUsers.owner.uid, targetKind: "local_account", targetId: player.uid, before: null });
    expect(audit!.after).toEqual({ resetCodeId: row!.id, expiresAt: row!.expiresAt.toISOString() });
    for (const secret of [code, canonical, row!.codeHash]) {
      expect(JSON.stringify(audit)).not.toContain(secret);
      expect(JSON.stringify(logged.slice(mark))).not.toContain(secret);
    }
  });

  it("EVERY failure is the same answer, and none of them hashes a password", async () => {
    const good = await cheapAccount();
    const goodCode = await issueCode(good.uid);

    const expired = await cheapAccount();
    const expiredCode = await issueCode(expired.uid);
    await db.execute(
      sql`update auth_reset_codes set created_at = now() - interval '25 hours', expires_at = now() - interval '1 hour' where uid = ${expired.uid}`
    );

    const used = await cheapAccount();
    const usedCode = await issueCode(used.uid);
    expect((await call("auth.redeemResetCode", { loginName: used.loginName, code: usedCode, newPassword: NEW_PASSWORD })).status).toBe(200);

    const exhausted = await cheapAccount();
    const exhaustedCode = await issueCode(exhausted.uid);
    await db.update(authResetCodes).set({ attempts: RESET_CODE_MAX_ATTEMPTS }).where(eq(authResetCodes.uid, exhausted.uid));

    const never = await cheapAccount(); // an account with no code at all

    const hash = vi.mocked(hashPassword);
    const verify = vi.mocked(verifyPassword);
    hash.mockClear();
    verify.mockClear();
    const tries: Array<[what: string, loginName: string, code: string]> = [
      ["no such login", uniqueLogin("ghost"), goodCode],
      ["a login that could never exist", "no such login!", goodCode],
      ["the wrong code", good.loginName, "0000-0000-0000-0000"],
      ["another account's code", never.loginName, goodCode],
      ["something that is not a code", good.loginName, "nope"],
      ["an expired code", expired.loginName, expiredCode],
      ["a used code", used.loginName, usedCode],
      ["a code tried too often", exhausted.loginName, exhaustedCode],
      ["an account with no code", never.loginName, "0000-0000-0000-0000"],
    ];
    for (const [what, loginName, code] of tries) {
      const reply = await call("auth.redeemResetCode", { loginName, code, newPassword: "the password i wanted" });
      expect(seen(reply), what).toEqual({ ...RESET_INVALID, setCookie: [] });
    }
    expect(hash).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();

    // Nothing above changed any password…
    for (const account of [good, expired, exhausted, never]) expect((await accountRow(account.uid)).passwordHash).toBe(account.passwordHash);
    // …and the good code still works. Of the two bad tries against its
    // account only the wrong CODE used one up; "nope" cannot be a code at all.
    expect((await codeRows(good.uid))[0]!.attempts).toBe(1);
    expect((await call("auth.redeemResetCode", { loginName: good.loginName, code: goodCode, newPassword: NEW_PASSWORD })).status).toBe(200);
  });

  it("a used code cannot be used again — not even by the same player a second later", async () => {
    const player = await cheapAccount();
    const code = await issueCode(player.uid);
    expect((await call("auth.redeemResetCode", { loginName: player.loginName, code, newPassword: NEW_PASSWORD })).status).toBe(200);
    const hashAfterFirst = (await accountRow(player.uid)).passwordHash;
    expect(seen(await call("auth.redeemResetCode", { loginName: player.loginName, code, newPassword: "a third passphrase" }))).toMatchObject(RESET_INVALID);
    expect((await accountRow(player.uid)).passwordHash).toBe(hashAfterFirst);
  });

  it("two requests with the right code at the same instant: exactly one wins", async () => {
    const player = await cheapAccount();
    const code = await issueCode(player.uid);
    const redeem = (newPassword: string) => failure(redeemResetCode(db, { loginName: player.loginName, code, newPassword, now: new Date() }));
    const [first, second] = await Promise.all([redeem("first new passphrase"), redeem("second new passphrase")]);
    // One succeeded (null), the other got the one refusal.
    expect([first, second].filter((r) => r === null)).toHaveLength(1);
    expect([first, second].filter((r) => r === "RESET_CODE_INVALID")).toHaveLength(1);
    // The password is the winner's, whole — and the loser's is not.
    const [winner, loser] = first === null ? ["first new passphrase", "second new passphrase"] : ["second new passphrase", "first new passphrase"];
    expect((await call("auth.signIn", { loginName: player.loginName, password: winner })).status).toBe(200);
    expect((await call("auth.signIn", { loginName: player.loginName, password: loser })).status).toBe(401);
  });

  it("tries are capped: after ten wrong codes the RIGHT one no longer works", async () => {
    const player = await cheapAccount();
    const code = await issueCode(player.uid);
    for (let i = 0; i < RESET_CODE_MAX_ATTEMPTS; i++) {
      expect(seen(await call("auth.redeemResetCode", { loginName: player.loginName, code: "ZZZZ-ZZZZ-ZZZZ-ZZZZ", newPassword: NEW_PASSWORD }))).toMatchObject(RESET_INVALID);
    }
    expect((await codeRows(player.uid))[0]!.attempts).toBe(RESET_CODE_MAX_ATTEMPTS);
    expect(seen(await call("auth.redeemResetCode", { loginName: player.loginName, code, newPassword: NEW_PASSWORD }))).toMatchObject(RESET_INVALID);
    expect((await codeRows(player.uid))[0]!.attempts).toBe(RESET_CODE_MAX_ATTEMPTS);
    expect((await accountRow(player.uid)).passwordHash).toBe(player.passwordHash);
    // The sysop issues another, and that one works.
    const fresh = await issueCode(player.uid);
    expect((await call("auth.redeemResetCode", { loginName: player.loginName, code: fresh, newPassword: NEW_PASSWORD })).status).toBe(200);
  });

  it("concurrent wrong tries are each counted, and never more than the cap are compared", async () => {
    const player = await cheapAccount();
    await issueCode(player.uid);
    const results = await Promise.all(
      Array.from({ length: 25 }, () => failure(redeemResetCode(db, { loginName: player.loginName, code: "ZZZZ-ZZZZ-ZZZZ-ZZZZ", newPassword: NEW_PASSWORD, now: new Date() })))
    );
    expect(results).toEqual(Array(25).fill("RESET_CODE_INVALID"));
    expect((await codeRows(player.uid))[0]!.attempts).toBe(RESET_CODE_MAX_ATTEMPTS);
  });

  it("a new code replaces the old one: an account never has two that work", async () => {
    const player = await cheapAccount();
    const first = await issueCode(player.uid);
    const second = await issueCode(player.uid);
    expect(second).not.toBe(first);
    expect(await codeRows(player.uid)).toHaveLength(1);
    expect(seen(await call("auth.redeemResetCode", { loginName: player.loginName, code: first, newPassword: NEW_PASSWORD }))).toMatchObject(RESET_INVALID);
    expect((await call("auth.redeemResetCode", { loginName: player.loginName, code: second, newPassword: NEW_PASSWORD })).status).toBe(200);
  });

  it("the new password must pass the sign-up rule — and a refusal for that does not use up a try", async () => {
    const player = await cheapAccount();
    const code = await issueCode(player.uid);
    const reply = await call("auth.redeemResetCode", { loginName: player.loginName, code, newPassword: "short" });
    expect(reply.status).toBe(400);
    expect(reply.error!.message).toBe("Password must be 10-200 characters.");
    expect((await codeRows(player.uid))[0]!.attempts).toBe(0);
  });

  it("does not re-enable a disabled account", async () => {
    const player = await cheapAccount();
    await db.update(localAccounts).set({ disabledAt: new Date() }).where(eq(localAccounts.uid, player.uid));
    const code = await issueCode(player.uid);
    expect((await call("auth.redeemResetCode", { loginName: player.loginName, code, newPassword: NEW_PASSWORD })).status).toBe(200);
    expect((await accountRow(player.uid)).disabledAt).not.toBeNull();
    const reply = await call("auth.signIn", { loginName: player.loginName, password: NEW_PASSWORD });
    expect(reply.status).toBe(403);
  });

  it("a code issued by an admin dies if the account is promoted to that admin's rank before it is redeemed", async () => {
    const target = await cheapAccount();
    const code = await issueCode(target.uid, "admin");
    await db.insert(users).values({ id: target.uid, displayName: `Promoted ${randomUUID().replace(/-/g, "").slice(0, 8)}` });
    await db.insert(adminUsers).values({ userId: target.uid, role: "owner", createdBy: "test" });
    expect(seen(await call("auth.redeemResetCode", { loginName: target.loginName, code, newPassword: NEW_PASSWORD }))).toMatchObject(RESET_INVALID);
    expect((await accountRow(target.uid)).passwordHash).toBe(target.passwordHash);
    // An owner's code for the same account does work.
    const ownersCode = await issueCode(target.uid, "owner");
    expect((await call("auth.redeemResetCode", { loginName: target.loginName, code: ownersCode, newPassword: NEW_PASSWORD })).status).toBe(200);
  });

  it("codes die with their issuer's role: removed from the roster, or demoted below admin", async () => {
    const issuer = await consoleUser("admin");
    const [a, b] = [await cheapAccount(), await cheapAccount()];
    const codeA = (await call("admin.accounts.issueResetCode", { uid: a.uid }, { bearer: issuer.accessToken })).data.code as string;
    const codeB = (await call("admin.accounts.issueResetCode", { uid: b.uid }, { bearer: issuer.accessToken })).data.code as string;

    await db.update(adminUsers).set({ role: "moderator" }).where(eq(adminUsers.userId, issuer.uid));
    expect(seen(await call("auth.redeemResetCode", { loginName: a.loginName, code: codeA, newPassword: NEW_PASSWORD }))).toMatchObject(RESET_INVALID);

    await db.delete(adminUsers).where(eq(adminUsers.userId, issuer.uid));
    expect(seen(await call("auth.redeemResetCode", { loginName: b.loginName, code: codeB, newPassword: NEW_PASSWORD }))).toMatchObject(RESET_INVALID);
  });
});

// ── the console's accounts desk ────────────────────────────────────────────

describe("admin.accounts.*", () => {
  const MUTATIONS = ["issueResetCode", "setDisabled", "revokeSessions"] as const;
  const inputFor = (name: (typeof MUTATIONS)[number], uid: string) => (name === "setDisabled" ? { uid, disabled: true } : { uid });

  it("list finds accounts by the start of a login name or by uid, and shows what the console needs", async () => {
    const stem = `find_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    const a = await cheapAccount(PASSWORD, `${stem}_a`);
    const b = await cheapAccount(PASSWORD, `${stem}_b`);
    await db.insert(users).values({ id: a.uid, displayName: "Captain Findable" });
    // a: two sessions (one of them signed out) and a waiting reset code; b: locked.
    const first = cookieFrom(await call("auth.signIn", { loginName: a.loginName, password: PASSWORD }));
    await call("auth.signIn", { loginName: a.loginName, password: PASSWORD });
    await call("auth.signOut", {}, { cookie: first });
    await issueCode(a.uid);
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) await call("auth.signIn", { loginName: b.loginName, password: WRONG });

    const found = await call("admin.accounts.list", { loginNamePrefix: stem.toUpperCase() }, as("admin"));
    expect(found.status).toBe(200);
    expect(found.data.map((r: Json) => r.loginName)).toEqual([a.loginName, b.loginName]);
    const [rowA, rowB] = found.data;
    const sessionsA = await sessionRows(a.uid);
    expect(rowA).toEqual({
      uid: a.uid,
      loginName: a.loginName,
      displayName: "Captain Findable",
      consoleRole: null,
      createdAt: (await accountRow(a.uid)).createdAt.toISOString(),
      passwordChangedAt: (await accountRow(a.uid)).passwordChangedAt.toISOString(),
      disabledAt: null,
      lockedUntil: null,
      failedAttempts: 0,
      activeSessions: 1,
      lastUsedAt: new Date(Math.max(...sessionsA.map((s) => s.lastUsedAt.getTime()))).toISOString(),
      resetCodeExpiresAt: (await codeRows(a.uid))[0]!.expiresAt.toISOString(),
    });
    expect(rowB).toMatchObject({ uid: b.uid, displayName: null, failedAttempts: 5, activeSessions: 0, lastUsedAt: null, resetCodeExpiresAt: null });
    expect(new Date(rowB.lockedUntil).getTime()).toBeGreaterThan(Date.now());

    // `_` in a prefix means itself, not "any character".
    expect((await call("admin.accounts.list", { loginNamePrefix: `${stem}_` }, as("admin"))).data).toHaveLength(2);
    expect((await call("admin.accounts.list", { loginNamePrefix: `${stem}x` }, as("admin"))).data).toEqual([]);
    expect((await call("admin.accounts.list", { loginNamePrefix: "%" }, as("admin"))).data).toEqual([]);

    const byUid = await call("admin.accounts.list", { uid: b.uid }, as("owner"));
    expect(byUid.data.map((r: Json) => r.uid)).toEqual([b.uid]);
    expect((await call("admin.accounts.list", { uid: "l_00000000000000000000000000000000" }, as("owner"))).data).toEqual([]);
    // A console user's own role shows.
    const me = await call("admin.accounts.list", { uid: consoleUsers.moderator.uid }, as("owner"));
    expect(me.data[0].consoleRole).toBe("moderator");
    // No input at all: a page, capped.
    const page = await call("admin.accounts.list", { limit: 3 }, as("owner"));
    expect(page.data).toHaveLength(3);
  });

  it("list NEVER carries a password hash, a token hash, a session id or a reset code", async () => {
    const stem = `leak_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    const account = await cheapAccount(PASSWORD, `${stem}_a`);
    await call("auth.signIn", { loginName: account.loginName, password: PASSWORD });
    const code = await issueCode(account.uid);
    const reply = await call("admin.accounts.list", { loginNamePrefix: stem }, as("owner"));
    expect(reply.data).toHaveLength(1);
    expect(Object.keys(reply.data[0]).sort()).toEqual(
      [
        "activeSessions", "consoleRole", "createdAt", "disabledAt", "displayName", "failedAttempts",
        "lastUsedAt", "lockedUntil", "loginName", "passwordChangedAt", "resetCodeExpiresAt", "uid",
      ].sort()
    );
    const wire = JSON.stringify(reply.data);
    const [session] = await sessionRows(account.uid);
    const [codeRow] = await codeRows(account.uid);
    for (const secret of [account.passwordHash, "$scrypt$", session!.id, session!.refreshTokenHash, codeRow!.id, codeRow!.codeHash, code, normalizeResetCode(code)!]) {
      expect(wire).not.toContain(secret);
    }
  });

  it("is for admins and owners: a viewer and a moderator are refused everything, the list included", async () => {
    const target = await cheapAccount();
    for (const who of ["viewer", "moderator"] as const) {
      const list = await call("admin.accounts.list", { uid: target.uid }, as(who));
      expect(list.status).toBe(403);
      for (const name of MUTATIONS) {
        const reply = await call(`admin.accounts.${name}`, inputFor(name, target.uid), as(who));
        expect(reply.status, `${who} ${name}`).toBe(403);
        expect(reply.error!.data.code).toBe("FORBIDDEN");
        // The role gate is ahead of input parsing: a malformed call is refused the same way.
        expect((await call(`admin.accounts.${name}`, {}, as(who))).status).toBe(403);
      }
    }
    // Someone with no console access at all, and nobody at all.
    const stranger = await signedIn();
    expect((await call("admin.accounts.list", {}, { bearer: stranger.accessToken })).status).toBe(403);
    expect((await call("admin.accounts.issueResetCode", { uid: target.uid }, { bearer: stranger.accessToken })).status).toBe(403);
    expect((await call("admin.accounts.issueResetCode", { uid: target.uid })).status).toBe(401);
    // Nothing happened to the target.
    expect(await codeRows(target.uid)).toHaveLength(0);
    expect((await accountRow(target.uid)).disabledAt).toBeNull();
  });

  it("an admin can manage players, viewers and moderators — but NOT another admin, an owner, or themselves", async () => {
    // Allowed: a plain player, the viewer, the moderator.
    for (const uid of [(await cheapAccount()).uid, consoleUsers.viewer.uid, consoleUsers.moderator.uid]) {
      expect((await call("admin.accounts.issueResetCode", { uid }, as("admin"))).status).toBe(200);
      await db.delete(authResetCodes).where(eq(authResetCodes.uid, uid));
    }
    // Refused: every mutation, on a peer, on an owner and on the admin's own account.
    for (const target of ["admin2", "owner", "admin"] as const) {
      const uid = consoleUsers[target].uid;
      for (const name of MUTATIONS) {
        const reply = await call(`admin.accounts.${name}`, inputFor(name, uid), as("admin"));
        expect(reply.status, `admin → ${target} ${name}`).toBe(name === "setDisabled" && target === "admin" ? 400 : 403);
      }
      expect(await codeRows(uid)).toHaveLength(0);
      expect((await accountRow(uid)).disabledAt).toBeNull();
      expect((await liveSessions(uid)).length).toBeGreaterThan(0);
      expect(await auditRows(uid, "accounts.issueResetCode")).toHaveLength(0);
    }
    const refused = await call("admin.accounts.issueResetCode", { uid: consoleUsers.owner.uid }, as("admin"));
    expect(refused.error!.message).toMatch(/belongs to a console owner/);
    // The admin can still SEE those accounts.
    expect((await call("admin.accounts.list", { uid: consoleUsers.owner.uid }, as("admin"))).data[0].consoleRole).toBe("owner");
  });

  it("an owner can manage anyone, another owner included — but cannot disable their own account", async () => {
    for (const target of ["owner2", "admin2", "moderator"] as const) {
      const uid = consoleUsers[target].uid;
      expect((await call("admin.accounts.issueResetCode", { uid }, as("owner"))).status).toBe(200);
      await db.delete(authResetCodes).where(eq(authResetCodes.uid, uid));
    }
    const self = await call("admin.accounts.setDisabled", { uid: consoleUsers.owner.uid, disabled: true }, as("owner"));
    expect(seen(self)).toMatchObject({ status: 400, message: "You cannot disable your own account." });
    expect((await accountRow(consoleUsers.owner.uid)).disabledAt).toBeNull();
  });

  it("an unknown uid is NOT_FOUND for every mutation, and writes no audit row", async () => {
    const ghost = `l_${randomBytes(16).toString("hex")}`;
    for (const name of MUTATIONS) {
      const reply = await call(`admin.accounts.${name}`, inputFor(name, ghost), as("owner"));
      expect(reply.status).toBe(404);
    }
    expect(await db.select().from(auditLog).where(eq(auditLog.targetId, ghost))).toEqual([]);
  });

  it("setDisabled: signs the account out everywhere, blocks sign-in and refresh AT ONCE, and is audited; enabling undoes only the flag", async () => {
    const player = await signedIn();
    const phone = cookieFrom(await call("auth.signIn", { loginName: player.loginName, password: PASSWORD }));
    expect((await call("authedPing", {}, { bearer: player.accessToken })).status).toBe(200);

    const disabled = await call("admin.accounts.setDisabled", { uid: player.uid, disabled: true }, as("admin"));
    expect(disabled.status).toBe(200);
    const disabledAt = (await accountRow(player.uid)).disabledAt!;
    expect(disabled.data).toEqual({ uid: player.uid, disabledAt: disabledAt.toISOString(), sessionsRevoked: 2 });

    // The access token issued before is refused on the very next request…
    expect((await call("authedPing", {}, { bearer: player.accessToken })).status).toBe(401);
    // …no session refreshes…
    expect(await liveSessions(player.uid)).toHaveLength(0);
    expect((await call("auth.refresh", {}, { cookie: player.cookie })).status).toBe(401);
    expect((await call("auth.refresh", {}, { cookie: phone })).status).toBe(401);
    // …and signing in says "disabled" only to someone with the right password.
    const right = await call("auth.signIn", { loginName: player.loginName, password: PASSWORD });
    expect(seen(right)).toMatchObject({ status: 403, message: "This account has been disabled." });
    expect(seen(await call("auth.signIn", { loginName: player.loginName, password: WRONG }))).toMatchObject(BAD_CREDENTIALS);

    // Disabling twice keeps the original time and still answers.
    const again = await call("admin.accounts.setDisabled", { uid: player.uid, disabled: true }, as("admin"));
    expect(again.data).toEqual({ uid: player.uid, disabledAt: disabledAt.toISOString(), sessionsRevoked: 0 });

    const enabled = await call("admin.accounts.setDisabled", { uid: player.uid, disabled: false }, as("owner"));
    expect(enabled.data).toEqual({ uid: player.uid, disabledAt: null, sessionsRevoked: 0 });
    // The old token stays dead; the player signs in again and is back.
    expect((await call("authedPing", {}, { bearer: player.accessToken })).status).toBe(401);
    const back = await call("auth.signIn", { loginName: player.loginName, password: PASSWORD });
    expect(back.status).toBe(200);
    expect((await call("authedPing", {}, { bearer: back.data.accessToken })).data.uid).toBe(player.uid);

    const disableAudits = await auditRows(player.uid, "accounts.disable");
    expect(disableAudits).toHaveLength(2);
    expect(disableAudits.map((a) => a.actorUserId)).toEqual([consoleUsers.admin.uid, consoleUsers.admin.uid]);
    expect(disableAudits.find((a) => (a.before as Json).disabledAt === null)).toMatchObject({
      targetKind: "local_account",
      before: { disabledAt: null },
      after: { disabledAt: disabledAt.toISOString(), sessionsRevoked: 2 },
    });
    const [enableAudit] = await auditRows(player.uid, "accounts.enable");
    expect(enableAudit).toMatchObject({
      actorUserId: consoleUsers.owner.uid,
      before: { disabledAt: disabledAt.toISOString() },
      after: { disabledAt: null, sessionsRevoked: 0 },
    });
  });

  it("revokeSessions: every device is signed out and old access tokens refused at once; the password still works", async () => {
    const player = await signedIn();
    const phone = cookieFrom(await call("auth.signIn", { loginName: player.loginName, password: PASSWORD }));
    const reply = await call("admin.accounts.revokeSessions", { uid: player.uid }, as("admin"));
    expect(reply.data).toEqual({ uid: player.uid, sessionsRevoked: 2 });

    expect((await call("authedPing", {}, { bearer: player.accessToken })).status).toBe(401);
    expect((await call("auth.refresh", {}, { cookie: player.cookie })).status).toBe(401);
    expect((await call("auth.refresh", {}, { cookie: phone })).status).toBe(401);
    const back = await call("auth.signIn", { loginName: player.loginName, password: PASSWORD });
    expect(back.status).toBe(200);
    expect((await call("authedPing", {}, { bearer: back.data.accessToken })).status).toBe(200);
    expect((await accountRow(player.uid)).disabledAt).toBeNull();

    const [audit] = await auditRows(player.uid, "accounts.revokeSessions");
    expect(audit).toMatchObject({ actorUserId: consoleUsers.admin.uid, targetKind: "local_account", before: null, after: { sessionsRevoked: 2 } });
  });

  it("no audit row of any account action holds a secret", async () => {
    const player = await signedIn();
    const sessions = await sessionRows(player.uid);
    const code = await issueCode(player.uid);
    const [codeRow] = await codeRows(player.uid);
    await call("admin.accounts.revokeSessions", { uid: player.uid }, as("owner"));
    await call("admin.accounts.setDisabled", { uid: player.uid, disabled: true }, as("owner"));
    await call("admin.accounts.setDisabled", { uid: player.uid, disabled: false }, as("owner"));

    const rows = await db.select().from(auditLog).where(eq(auditLog.targetId, player.uid));
    expect(rows.map((r) => r.action).sort()).toEqual(["accounts.disable", "accounts.enable", "accounts.issueResetCode", "accounts.revokeSessions"]);
    const everything = JSON.stringify(rows);
    const secrets = [
      code,
      normalizeResetCode(code)!,
      codeRow!.codeHash,
      player.passwordHash,
      "$scrypt$",
      PASSWORD,
      player.accessToken,
      ...sessions.flatMap((s) => [s.id, s.refreshTokenHash]),
    ];
    for (const secret of secrets) expect(everything).not.toContain(secret);
    for (const row of rows) expect(row.actorUserId).toBe(consoleUsers.owner.uid);
  });
});

// ── what "at once" does not cover ──────────────────────────────────────────

describe("the access-token cutoff is by account, and only for the actions that say so", () => {
  it("another account's tokens are untouched, and sign-out still does not cut a token (as before)", async () => {
    const [a, b] = [await signedIn(), await signedIn()];
    await call("admin.accounts.revokeSessions", { uid: a.uid }, as("owner"));
    expect((await call("authedPing", {}, { bearer: a.accessToken })).status).toBe(401);
    expect((await call("authedPing", {}, { bearer: b.accessToken })).status).toBe(200);
    await call("auth.signOut", {}, { cookie: b.cookie });
    expect((await call("authedPing", {}, { bearer: b.accessToken })).status).toBe(200);
  });

  it("a refused token is an anonymous request with a logged reason, never an error and never the token", async () => {
    const player = await signedIn();
    await call("admin.accounts.revokeSessions", { uid: player.uid }, as("owner"));
    const mark = logged.length;
    expect((await call("authedPing", {}, { bearer: player.accessToken })).status).toBe(401);
    expect((await call("ping", {}, { bearer: player.accessToken })).status).toBe(200);
    const lines = logged.slice(mark).filter((l) => l.msg === "invalid access token");
    expect(lines.map((l) => l.reason)).toEqual(["cut-off", "cut-off"]);
    expect(JSON.stringify(logged)).not.toContain(player.accessToken.split(".")[2]);
  });
});

describe("open live streams are closed too", () => {
  it("disable, console sign-out, a password change and a redeemed reset code each announce the account on the revocation channel", async () => {
    // A live stream is authenticated once, when it connects. The game drops a
    // uid's streams when that uid is announced on this channel (live.ts —
    // the mechanism a ban uses); here we only listen for the announcement.
    const listener = postgres(DATABASE_URL, { max: 1 });
    const announced: string[] = [];
    await listener.listen(REVOCATIONS_CHANNEL, (payload) => {
      const uid = (JSON.parse(payload) as { uid?: string }).uid;
      if (uid) announced.push(uid);
    });
    try {
      const [disabled, signedOut, changed, reset, untouched] = [await signedIn(), await signedIn(), await signedIn(), await signedIn(), await signedIn()];
      await call("admin.accounts.setDisabled", { uid: disabled.uid, disabled: true }, as("owner"));
      await call("admin.accounts.revokeSessions", { uid: signedOut.uid }, as("owner"));
      await call("auth.changePassword", { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, { bearer: changed.accessToken });
      const code = await issueCode(reset.uid);
      await call("auth.redeemResetCode", { loginName: reset.loginName, code, newPassword: NEW_PASSWORD });
      // Things that end nothing announce nothing.
      await call("admin.accounts.setDisabled", { uid: disabled.uid, disabled: false }, as("owner"));
      await call("auth.changePassword", { currentPassword: WRONG, newPassword: NEW_PASSWORD }, { bearer: untouched.accessToken });
      await call("auth.redeemResetCode", { loginName: untouched.loginName, code: "0000-0000-0000-0000", newPassword: NEW_PASSWORD });

      const expected = [disabled.uid, signedOut.uid, changed.uid, reset.uid];
      await vi.waitFor(() => expect(announced.filter((uid) => expected.includes(uid)).sort()).toEqual([...expected].sort()), { timeout: 5_000 });
      expect(announced).not.toContain(untouched.uid);
    } finally {
      await listener.end();
    }
  });
});

// ── the rate bucket, end to end ────────────────────────────────────────────

describe("the auth rate bucket in front of the real router", () => {
  it("the fourth sign-in a minute from one address is turned away before any hash runs — whatever bearer it carries", async () => {
    const saved = { RATE_LIMIT_AUTH: process.env.RATE_LIMIT_AUTH, CLIENT_IP_SOURCE: process.env.CLIENT_IP_SOURCE };
    process.env.RATE_LIMIT_AUTH = "3";
    process.env.CLIENT_IP_SOURCE = "proxy";
    const limited = await buildServer({ rateLimited: true });
    try {
      const limitedBase = `http://127.0.0.1:${(limited.server.address() as AddressInfo).port}`;
      const { loginName } = await cheapAccount();
      const fakeBearer = (sub: string) =>
        `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.x`;
      const attempt = (i: number, ip: string) =>
        call("auth.signIn", { loginName, password: WRONG }, { base: limitedBase, bearer: fakeBearer(`made-up-${i}`), headers: { "x-forwarded-for": ip } });

      const spy = vi.mocked(verifyPassword);
      spy.mockClear();
      for (let i = 0; i < 3; i++) expect((await attempt(i, "203.0.113.50")).status).toBe(401);
      expect(spy).toHaveBeenCalledTimes(3);

      const res = await fetch(`${limitedBase}/trpc/auth.signIn`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.50", authorization: `Bearer ${fakeBearer("made-up-99")}` },
        body: JSON.stringify({ loginName, password: PASSWORD }),
      });
      expect(res.status).toBe(429);
      expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
      expect(((await res.json()) as { message: string }).message).toMatch(/limit 3 per minute/);
      expect(spy).toHaveBeenCalledTimes(3);

      // Another address is not affected.
      expect((await attempt(100, "203.0.113.51")).status).toBe(401);
    } finally {
      await limited.close();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

// ── housekeeping ───────────────────────────────────────────────────────────

describe("pruneLocalAuth", () => {
  it("deletes sessions and reset codes that died over thirty days ago, and nothing that is alive or recently dead", async () => {
    const { uid } = await cheapAccount();
    const now = new Date();
    const days = (n: number) => new Date(now.getTime() - n * 86_400_000);
    const session = (label: string, v: { createdAt: Date; expiresAt: Date; revokedAt?: Date }) =>
      db
        .insert(authSessions)
        .values({ uid, refreshTokenHash: createHash("sha256").update(label + uid).digest("hex"), clientFamily: label, lastUsedAt: v.createdAt, ...v })
        .returning({ id: authSessions.id });
    await session("live", { createdAt: days(1), expiresAt: days(-59) });
    await session("expired-recently", { createdAt: days(70), expiresAt: days(10) });
    await session("revoked-recently", { createdAt: days(20), expiresAt: days(-40), revokedAt: days(5) });
    await session("expired-long-ago", { createdAt: days(100), expiresAt: days(31) });
    await session("revoked-long-ago", { createdAt: days(45), expiresAt: days(-15), revokedAt: days(31) });

    const code = (label: string, v: { createdAt: Date; expiresAt: Date; usedAt?: Date }) =>
      db.insert(authResetCodes).values({ uid, codeHash: createHash("sha256").update(label + uid).digest("hex"), issuedBy: label, ...v });
    // (One unused code per account at a time — the others here are used ones.)
    await code("used-recently", { createdAt: days(6), expiresAt: days(5), usedAt: days(5.5) });
    await code("used-long-ago", { createdAt: days(40), expiresAt: days(39), usedAt: days(39.5) });
    await code("open", { createdAt: days(0.5), expiresAt: days(-0.5) });

    expect(LOCAL_AUTH_RETENTION_MS).toBe(30 * 86_400_000);
    const result = await pruneLocalAuth(db, now);
    expect(result.sessions).toBeGreaterThanOrEqual(2);
    expect(result.resetCodes).toBeGreaterThanOrEqual(1);
    expect((await sessionRows(uid)).map((s) => s.clientFamily).sort()).toEqual(["expired-recently", "live", "revoked-recently"]);
    expect((await codeRows(uid)).map((c) => c.issuedBy).sort()).toEqual(["open", "used-recently"]);

    // Running it again finds nothing more of ours.
    await pruneLocalAuth(db, now);
    expect(await sessionRows(uid)).toHaveLength(3);
    expect(await codeRows(uid)).toHaveLength(2);
  });

  it("an unused code that expired long ago goes too", async () => {
    const { uid } = await cheapAccount();
    const now = new Date();
    await db.insert(authResetCodes).values({
      uid,
      codeHash: createHash("sha256").update(uid).digest("hex"),
      issuedBy: "test",
      createdAt: new Date(now.getTime() - 33 * 86_400_000),
      expiresAt: new Date(now.getTime() - 32 * 86_400_000),
    });
    await pruneLocalAuth(db, now);
    expect(await codeRows(uid)).toHaveLength(0);
  });
});

// ── the table's own rules ──────────────────────────────────────────────────

describe("auth_reset_codes refuses what the code should never write", () => {
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const tomorrow = () => new Date(Date.now() + 86_400_000);

  it("a second unused code for one account", async () => {
    const { uid } = await cheapAccount();
    await db.insert(authResetCodes).values({ uid, codeHash: hash("a"), issuedBy: "test", expiresAt: tomorrow() });
    await expect(db.insert(authResetCodes).values({ uid, codeHash: hash("b"), issuedBy: "test", expiresAt: tomorrow() })).rejects.toThrow();
    // Once the first is used, another may exist.
    await db.update(authResetCodes).set({ usedAt: new Date() }).where(eq(authResetCodes.uid, uid));
    await db.insert(authResetCodes).values({ uid, codeHash: hash("b"), issuedBy: "test", expiresAt: tomorrow() });
  });

  it.each([
    ["a code stored in clear", { codeHash: "K7QF-2MXD-9HTR-4WPA" }],
    ["an expiry that is not after its creation", { codeHash: hash("x"), expiresAt: new Date(Date.now() - 1000) }],
    ["a negative try count", { codeHash: hash("y"), attempts: -1 }],
  ])("%s", async (_what, values) => {
    const { uid } = await cheapAccount();
    await expect(db.insert(authResetCodes).values({ uid, issuedBy: "test", expiresAt: tomorrow(), ...values })).rejects.toThrow();
  });

  it("a code for an account that does not exist; and codes go when their account goes", async () => {
    await expect(
      db.insert(authResetCodes).values({ uid: `l_${randomBytes(16).toString("hex")}`, codeHash: hash("z"), issuedBy: "test", expiresAt: tomorrow() })
    ).rejects.toThrow();
    const { uid } = await cheapAccount();
    await db.insert(authResetCodes).values({ uid, codeHash: hash("w"), issuedBy: "test", expiresAt: tomorrow() });
    await db.delete(localAccounts).where(eq(localAccounts.uid, uid));
    expect(await codeRows(uid)).toHaveLength(0);
  });
});

// ── persisted cutoffs survive a restart ───────────────────────────────────

describe("persisted access-token cutoffs survive a server restart", () => {
  it("hydrating cutoffs after clearing memory still refuses revoked tokens while keeping post-changePassword tokens valid", async () => {
    const player = await signedIn();
    const oldToken = player.accessToken;

    // Change password: old token cut off, new token valid.
    const changed = await call(
      "auth.changePassword",
      { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
      { bearer: oldToken }
    );
    expect(changed.status).toBe(200);
    const newToken = changed.data.accessToken as string;

    // Simulate process restart: wipe in-memory table, then hydrate from DB.
    accessCutoffs.clear();
    const hydrated = await hydrateAccessCutoffs(db);
    expect(hydrated).toBeGreaterThanOrEqual(1);

    // Pre-change token stays refused; post-change token stays accepted.
    expect((await call("authedPing", {}, { bearer: oldToken })).status).toBe(401);
    expect((await call("authedPing", {}, { bearer: newToken })).status).toBe(200);

    // Revoke sessions from console, simulate another restart: newToken is now refused too.
    const revokeReply = await call("admin.accounts.revokeSessions", { uid: player.uid }, as("admin"));
    expect(revokeReply.status).toBe(200);

    accessCutoffs.clear();
    await hydrateAccessCutoffs(db);
    expect((await call("authedPing", {}, { bearer: newToken })).status).toBe(401);
  });
});

// ── last: what never reached a log ─────────────────────────────────────────

describe("nothing secret was logged by anything above", () => {
  it("no password, old or new", () => {
    const everything = JSON.stringify(logged);
    for (const secret of [PASSWORD, NEW_PASSWORD, WRONG, "bbs_refresh="]) expect(everything).not.toContain(secret);
  });
});
