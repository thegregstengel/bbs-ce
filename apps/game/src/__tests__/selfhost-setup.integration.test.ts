/**
 * A FRESH SELF-HOSTED SERVER, END TO END (SELF_HOSTED=1, AUTH_MODE=local) —
 * the M8 walk of the self-contained BBS plan (§10.1): an empty database →
 * unclaimed → wrong codes limited → a correct `setup.claim` → the BBS named
 * → a season created → a second account signs up, joins and moves.
 *
 * Over real HTTP, through the real request context, the real rate limiter and
 * real Postgres — in a database of its own (support/scratch-db.ts), because
 * "nobody has claimed this server" cannot be had in the shared one. Passwords
 * are hashed at production cost, which is why the timeouts are long.
 *
 * What it holds, besides the walk:
 *   - the first owner can ONLY be made with a correct claim: `bootstrapSelf`
 *     is refused, sign-up is shut while unclaimed, and no procedure on the
 *     whole router, called by a stranger, leaves a row in `admin_users`;
 *   - two correct claims at once produce ONE owner;
 *   - the code is logged once, stored only as a hash, dead after the claim,
 *     dead after too many tries, and replaced by `bbs setup-code`;
 *   - wrong code, used-up code and "already claimed" are one answer;
 *   - the sign-up policy (open / code / closed), and that the invite code
 *     reaches nobody below admin: not `site.info`, not `auth.methods`, not a
 *     viewer's config list, not the audit log.
 *
 * The tests run in order and each builds on the last, like the walk itself.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { fastifyTRPCPlugin } from "@trpc/server/adapters/fastify";
import { eq, sql } from "drizzle-orm";
import { adminUsers, auditLog, createDb, localAccounts, sectorLinks, setupCode, users, type Db } from "@bbs/db";
import { createCallerFactory, type LocalAuthContext } from "@bbs/contracts";

// Decided BEFORE any import below runs: the auth mode is read when auth.ts loads.
const env = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const keyFile = join(mkdtempSync(join(tmpdir(), "bbs-selfhost-setup-")), "secrets", "auth-signing-key.pem");
  process.env.AUTH_MODE = "local";
  process.env.AUTH_SIGNING_KEY_FILE = keyFile;
  process.env.SELF_HOSTED = "1";
  delete process.env.FIREBASE_PROJECT_ID;
  delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
  delete process.env.CLIENT_IP_SOURCE;
  delete process.env.RATE_LIMIT_ENABLED;
  delete process.env.RATE_LIMIT_AUTH;
  return { keyFile };
});

// Pass-through spy: the real hash runs; a test can see whether one was spent.
vi.mock("../auth/password.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../auth/password.js")>();
  return { ...real, hashPassword: vi.fn(real.hashPassword) };
});

import { hashPassword } from "../auth/password.js";
import { hashResetCode, normalizeResetCode } from "../auth/resetCode.js";
import { SETUP_CODE_LOG_EVENT, SETUP_CODE_LOG_PREFIX, SETUP_CODE_MAX_ATTEMPTS, makeSetupCode } from "../auth/setupCode.js";
import { buildCreateContext } from "../context.js";
import { AUTH_RATE_LIMITS, registerRateLimit } from "../ratelimit.js";
import { createAccountWithSession } from "../repos/localAccounts.js";
import { SetupError, admitSetupCode, issueSetupCode } from "../repos/setup.js";
import { appRouter } from "../router.js";
import { prepareSelfHostedServer } from "../selfhost/boot.js";
import { MAX_BATCH_SIZE, buildOnError } from "../transport.js";
import { createScratchDatabase, type ScratchDatabase } from "./support/scratch-db.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let scratch: ScratchDatabase;
let db: Db;
let app: FastifyInstance;
let base = "";

/** Every line the server logs, through Fastify's real logger — what `docker logs` would show. */
const logged: Array<Record<string, unknown> & { msg?: string }> = [];
const logStream = { write: (line: string) => void logged.push(JSON.parse(line)) };

beforeAll(async () => {
  scratch = await createScratchDatabase("setup");
  db = createDb(scratch.url);
  app = Fastify({ logger: { level: "info", stream: logStream }, maxParamLength: 5000 });
  // The production order: the limiter, then the tRPC plugin.
  await registerRateLimit(app);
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
  await db?.$client.end({ timeout: 5 });
  await scratch?.drop();
  rmSync(dirname(dirname(env.keyFile)), { recursive: true, force: true });
});

// ── helpers ────────────────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

interface Reply {
  status: number;
  data: Json;
  error: { message: string; data: { code: string } } | undefined;
  setCookie: string[];
  retryAfter: string | null;
  text: string;
}

let addressCounter = 0;
/** A client address nobody has used yet — its own sign-in rate budget (the limiter counts by address). */
const freshAddress = () => `203.0.113.${(addressCounter += 1)}`;

/** One tRPC call over HTTP, as any client would make it. Queries are sent as POST (method override), like the client does. */
async function call(path: string, input?: unknown, opts: { bearer?: string; from?: string } = {}): Promise<Reply> {
  const res = await fetch(`${base}/trpc/${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": "Mozilla/5.0 (test) Firefox/140",
      "x-forwarded-for": opts.from ?? freshAddress(),
      ...(opts.bearer ? { authorization: `Bearer ${opts.bearer}` } : {}),
    },
    ...(input === undefined ? {} : { body: JSON.stringify(input) }),
  });
  const text = await res.text();
  const body = JSON.parse(text) as { result?: { data: Json }; error?: Reply["error"] };
  return { status: res.status, data: body.result?.data, error: body.error, setCookie: res.headers.getSetCookie(), retryAfter: res.headers.get("retry-after"), text };
}

const createCaller = createCallerFactory(appRouter);
/** A stand-in for the request's built-in-account tools, for calls made without HTTP. */
const stubLocalAuth: LocalAuthContext = {
  issueAccessToken: () => ({ token: "stub", expiresAt: new Date(Date.now() + 3_600_000) }),
  readRefreshCookie: () => null,
  setRefreshCookie: () => {},
  clearRefreshCookie: () => {},
};
function callerFor(uid: string | null) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: false, emailVerified: false, signInProvider: uid ? "local" : null, email: null },
    localAuth: stubLocalAuth,
  });
}

const PASSWORD = "correct horse battery staple";
const OWNER_PASSWORD = "the sysop's own long password";
const uniqueLogin = (prefix: string) => `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
const adminCount = async () => (await db.select().from(adminUsers)).length;
const setupLines = () => logged.filter((line) => typeof line.msg === "string" && line.msg.startsWith(SETUP_CODE_LOG_PREFIX));
/** A code of the right shape that is not the code. */
const wrongCode = () => makeSetupCode(randomBytes(10)).code;
const codeRow = async () => (await db.select().from(setupCode))[0];

/** What every failed claim says — the same for a wrong code, a used-up one, and a claimed server. */
let refusal = "";
/** The code the sysop reads in the log, and later the one `bbs setup-code` hands out. */
let code = "";
let owner: { uid: string; accessToken: string; loginName: string };

// ── the walk ───────────────────────────────────────────────────────────────

describe("an unclaimed server", () => {
  it("the first boot prints ONE setup line, and stores only the code's hash", async () => {
    expect(await adminCount()).toBe(0);
    await prepareSelfHostedServer(db, process.env, app.log, { authMode: "local" });

    const lines = setupLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.msg).toMatch(/^BBS SETUP — open http:\/\/<this host>\/admin\/setup and enter code {2}[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
    expect(lines[0]!.event).toBe(SETUP_CODE_LOG_EVENT);
    code = lines[0]!.setupCode as string;
    expect(lines[0]!.msg!.endsWith(code)).toBe(true);

    const row = await codeRow();
    expect(row).toMatchObject({ id: true, attempts: 0, issuedBy: "boot" });
    expect(row!.codeHash).toBe(hashResetCode(normalizeResetCode(code)!));
    expect(JSON.stringify(row)).not.toContain(code.replace(/-/g, ""));
  });

  it("the table holds one code at most — the database's rule", async () => {
    await expect(db.execute(sql`insert into setup_code (id, code_hash, issued_by) values (false, ${"a".repeat(64)}, 'boot')`)).rejects.toThrow();
    await expect(db.execute(sql`insert into setup_code (code_hash, issued_by) values (${"a".repeat(64)}, 'boot')`)).rejects.toThrow();
    expect(await db.select().from(setupCode)).toHaveLength(1);
  });

  it("says so: setup.status, site.info and auth.methods", async () => {
    expect((await call("setup.status")).data).toEqual({ claimed: false, hasSeason: false, building: false, authMode: "local" });
    expect((await call("site.info")).data).toEqual({ name: null, sysopContact: null, motd: null, signUp: "closed" });
    expect((await call("auth.methods")).data.local.signUp).toBe(false);
  });

  it("takes no sign-ups: nobody but the sysop has business here yet", async () => {
    const reply = await call("auth.signUp", { loginName: uniqueLogin("early"), password: PASSWORD });
    expect(reply.status).toBe(403);
    expect(reply.error!.message).toBe("This BBS is still being set up. Sign-up opens once the sysop has finished.");
    expect(await db.select().from(localAccounts)).toHaveLength(0);
  });

  it("bootstrapSelf: refused when self-hosted — and exactly what it was when not", async () => {
    // An account that exists before the claim (a restored database, say), with a captain.
    const session = await createAccountWithSession(db, { loginName: uniqueLogin("stranger"), password: PASSWORD, clientFamily: "other", now: new Date() });
    const stranger = callerFor(session.uid);
    await stranger.player.bootstrap({ displayName: "Early Bird" });

    await expect(stranger.admin.admins.bootstrapAvailable()).resolves.toEqual({ available: false });
    await expect(stranger.admin.admins.bootstrapSelf({ confirm: "BOOTSTRAP" })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "On a self-hosted BBS the first owner is created with the setup code from the server log.",
    });
    expect(await adminCount()).toBe(0);

    // The same caller, the same empty roster, without the flag: the hosted game's behaviour, untouched.
    delete process.env.SELF_HOSTED;
    try {
      await expect(stranger.admin.admins.bootstrapAvailable()).resolves.toEqual({ available: true });
      await expect(stranger.admin.admins.bootstrapSelf({ confirm: "BOOTSTRAP" })).resolves.toEqual({ userId: session.uid, role: "owner" });
      expect(await db.select().from(adminUsers)).toMatchObject([{ userId: session.uid, role: "owner", createdBy: "self-bootstrap" }]);
    } finally {
      process.env.SELF_HOSTED = "1";
      // Back to unclaimed for the rest of the walk.
      await db.delete(adminUsers);
    }
    expect(await adminCount()).toBe(0);
  });

  it("NO procedure on the router, called by a stranger or by nobody, makes an admin", async () => {
    const [account] = await db.select().from(localAccounts);
    const callers = [callerFor(null), callerFor(account!.uid)];
    const procedures = appRouter._def.procedures as unknown as Record<string, { _def: { type: string } }>;
    const paths = Object.entries(procedures)
      .filter(([, p]) => p._def.type !== "subscription")
      .map(([path]) => path);
    expect(paths.length).toBeGreaterThan(300);
    expect(paths).toContain("admin.admins.bootstrapSelf");
    expect(paths).toContain("admin.admins.grant");
    expect(paths).toContain("setup.claim");

    let calls = 0;
    for (const caller of callers) {
      for (const path of paths) {
        // Walk `admin.admins.grant` → caller.admin.admins.grant.
        const procedure = path.split(".").reduce<unknown>((node, key) => (node as Record<string, unknown>)[key], caller) as (input?: unknown) => Promise<unknown>;
        // With no input, with an empty one, and with the two inputs that would matter if a door were open.
        for (const input of [undefined, {}, { confirm: "BOOTSTRAP" }, { userId: account!.uid, role: "owner" }]) {
          await procedure(input).catch(() => {});
          calls += 1;
        }
      }
    }
    expect(calls).toBe(paths.length * 8);
    expect(await adminCount()).toBe(0);
    // Still the same unclaimed server; nothing above spent or replaced the code.
    expect((await call("setup.status")).data.claimed).toBe(false);
    expect((await codeRow())!.codeHash).toBe(hashResetCode(normalizeResetCode(code)!));
  });
});

describe("guessing the setup code", () => {
  const claimInput = (tryCode: string) => ({ code: tryCode, loginName: uniqueLogin("guess"), password: OWNER_PASSWORD, captainName: "Guesser" });

  it("a wrong code is refused before anything is hashed or created, and each client address gets ten tries a minute", async () => {
    const from = freshAddress();
    const before = (await codeRow())!.attempts;
    vi.mocked(hashPassword).mockClear();

    // Text that cannot be a code at all: refused, and NOT counted against the code.
    const malformed = await call("setup.claim", claimInput("let-me-in"), { from });
    expect(malformed.status).toBe(401);
    refusal = malformed.error!.message;
    expect(refusal).toMatch(/^That setup code does not work\./);
    expect((await codeRow())!.attempts).toBe(before);

    // Nine well-formed wrong codes: the same answer, each one counted.
    for (let i = 0; i < AUTH_RATE_LIMITS.auth - 1; i++) {
      const reply = await call("setup.claim", claimInput(wrongCode()), { from });
      expect(reply.status).toBe(401);
      expect(reply.error!.message).toBe(refusal);
      expect(reply.setCookie).toEqual([]);
    }
    expect((await codeRow())!.attempts).toBe(before + AUTH_RATE_LIMITS.auth - 1);

    // The eleventh from this address — even with the RIGHT code — is turned away at the edge.
    const limited = await call("setup.claim", claimInput(code), { from });
    expect(limited.status).toBe(429);
    expect(Number(limited.retryAfter)).toBeGreaterThan(0);

    expect(hashPassword).not.toHaveBeenCalled();
    expect(await adminCount()).toBe(0);
    expect((await db.select().from(localAccounts)).filter((a) => a.loginName.startsWith("guess_"))).toEqual([]);
  });

  it("what is not secret is checked first, and says what is wrong — without spending a try", async () => {
    const before = (await codeRow())!.attempts;
    const short = await call("setup.claim", { code, loginName: uniqueLogin("sys"), password: "short", captainName: "Sysop" });
    expect(short.status).toBe(400);
    expect(short.error!.message).toBe("Password must be 10-200 characters.");
    const badLogin = await call("setup.claim", { code, loginName: "no spaces!", password: OWNER_PASSWORD, captainName: "Sysop" });
    expect(badLogin.error!.message).toMatch(/^Login name must be 3-24 characters/);
    const noCaptain = await call("setup.claim", { code, loginName: uniqueLogin("sys"), password: OWNER_PASSWORD });
    expect(noCaptain.error!.message).toBe("A login name, a password and a captain name are needed.");
    expect((await codeRow())!.attempts).toBe(before);
    expect(await adminCount()).toBe(0);
  });

  it("the code dies after its tries, whoever is asking — then `bbs setup-code` makes a new one that works", async () => {
    // Straight at the database function, so the per-address limit is out of the way:
    // this is the cap that holds against any number of addresses.
    const used = (await codeRow())!.attempts;
    for (let i = used; i < SETUP_CODE_MAX_ATTEMPTS; i++) {
      await expect(admitSetupCode(db, wrongCode())).rejects.toBeInstanceOf(SetupError);
    }
    expect((await codeRow())!.attempts).toBe(SETUP_CODE_MAX_ATTEMPTS);

    // Now even the right code is refused, with the same answer as a wrong one — and the count stops.
    await expect(admitSetupCode(db, code)).rejects.toMatchObject({ code: "CODE_INVALID" });
    const dead = await call("setup.claim", claimInput(code));
    expect(dead.status).toBe(401);
    expect(dead.error!.message).toBe(refusal);
    expect((await codeRow())!.attempts).toBe(SETUP_CODE_MAX_ATTEMPTS);
    expect(await adminCount()).toBe(0);

    // What `bbs setup-code` does (cli/commands.ts): a new code replaces the row.
    const fresh = await issueSetupCode(db, { issuedBy: "cli", now: new Date() });
    expect(fresh).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
    expect(fresh).not.toBe(code);
    expect(await codeRow()).toMatchObject({ attempts: 0, issuedBy: "cli" });
    // The code from the log is not the code any more.
    await expect(admitSetupCode(db, code)).rejects.toMatchObject({ code: "CODE_INVALID" });
    code = fresh!;
    // It was handed to the caller and written nowhere: the log still has its one line.
    expect(setupLines()).toHaveLength(1);
    expect(JSON.stringify(logged)).not.toContain(code);
  });
});

describe("the claim", () => {
  it("two correct claims at the same moment: exactly one owner", async () => {
    const first = { code, loginName: uniqueLogin("sysop"), password: OWNER_PASSWORD, captainName: "First Sysop" };
    // Typed the way a person types it: lower case, spaces for dashes.
    const second = { code: code.toLowerCase().replace(/-/g, " "), loginName: uniqueLogin("sysop"), password: OWNER_PASSWORD, captainName: "Second Sysop" };
    const replies = await Promise.all([call("setup.claim", first), call("setup.claim", second)]);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 401]);
    const won = replies[0]!.status === 200 ? replies[0]! : replies[1]!;
    const lost = replies[0]!.status === 200 ? replies[1]! : replies[0]!;
    const winner = replies[0]!.status === 200 ? first : second;
    const loser = replies[0]!.status === 200 ? second : first;
    expect(lost.error!.message).toBe(refusal);
    expect(lost.setCookie).toEqual([]);

    // ONE transaction made three things: the account, its captain, the owner role.
    expect(won.data.role).toBe("owner");
    expect(won.data.userId).toMatch(/^l_[0-9a-f]{32}$/);
    expect(await db.select().from(adminUsers)).toMatchObject([{ userId: won.data.userId, role: "owner", createdBy: "setup-claim" }]);
    expect(await db.select().from(users).where(eq(users.id, won.data.userId))).toMatchObject([{ displayName: winner.captainName }]);
    expect(await db.select().from(localAccounts).where(eq(localAccounts.uid, won.data.userId))).toMatchObject([{ loginName: winner.loginName }]);
    // The loser's account does not exist — nothing of a refused claim is kept.
    expect(await db.select().from(localAccounts).where(eq(localAccounts.loginName, loser.loginName))).toEqual([]);
    // The code is spent.
    expect(await db.select().from(setupCode)).toEqual([]);

    // Signed in exactly as auth.signIn would: a session in the body, the refresh token in the cookie only.
    expect(won.data.session.uid).toBe(won.data.userId);
    expect(won.data.session.refreshToken).toBeNull();
    expect(won.setCookie).toHaveLength(1);
    expect(won.setCookie[0]).toMatch(/^bbs_refresh=[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}; Max-Age=\d+; Path=\/trpc; HttpOnly; SameSite=Strict$/);
    owner = { uid: won.data.userId, accessToken: won.data.session.accessToken, loginName: winner.loginName };
    expect((await call("authedPing", {}, { bearer: owner.accessToken })).data.uid).toBe(owner.uid);
    expect((await call("admin.admins.me", undefined, { bearer: owner.accessToken })).data).toEqual({ userId: owner.uid, role: "owner" });
    // …and the password works on the ordinary sign-in.
    expect((await call("auth.signIn", { loginName: owner.loginName, password: OWNER_PASSWORD })).status).toBe(200);
  });

  it("left an audit row with no secret in it, and logged nothing new", async () => {
    const rows = await db.select().from(auditLog).where(eq(auditLog.action, "setup.claim"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorUserId: owner.uid,
      targetKind: "admin_user",
      targetId: owner.uid,
      before: null,
      after: { role: "owner", via: "setup-code", authMode: "local" },
    });
    const everything = JSON.stringify(await db.select().from(auditLog)) + JSON.stringify(logged);
    for (const secret of [code, code.replace(/-/g, ""), hashResetCode(normalizeResetCode(code)!), OWNER_PASSWORD, PASSWORD]) {
      expect(everything).not.toContain(secret);
    }
  });

  it("once claimed: the code is dead, and a replay gets the answer a wrong code gets", async () => {
    const replay = await call("setup.claim", { code, loginName: uniqueLogin("late"), password: OWNER_PASSWORD, captainName: "Too Late" });
    expect(replay.status).toBe(401);
    expect(replay.error!.message).toBe(refusal);
    const guess = await call("setup.claim", { code: wrongCode(), loginName: uniqueLogin("late"), password: OWNER_PASSWORD, captainName: "Too Late" });
    expect(guess.error!.message).toBe(refusal);
    expect(await adminCount()).toBe(1);
    expect((await call("setup.status")).data).toMatchObject({ claimed: true, hasSeason: false });

    // No code can be made for a claimed server — not by a restart, not by the CLI.
    await prepareSelfHostedServer(db, process.env, app.log, { authMode: "local" });
    expect(setupLines()).toHaveLength(1);
    expect(await issueSetupCode(db, { issuedBy: "cli", now: new Date() })).toBeNull();
    expect(await db.select().from(setupCode)).toEqual([]);
    // Even a code row put there by hand opens nothing: "is there an owner" is checked first.
    const planted = makeSetupCode(randomBytes(10));
    await db.insert(setupCode).values({ codeHash: planted.codeHash, issuedBy: "cli" });
    const viaPlanted = await call("setup.claim", { code: planted.code, loginName: uniqueLogin("late"), password: OWNER_PASSWORD, captainName: "Too Late" });
    expect(viaPlanted.status).toBe(401);
    expect(await adminCount()).toBe(1);
    await db.delete(setupCode);
  });
});

describe("the rest of the wizard: ordinary admin calls by the new owner", () => {
  const SITE = { name: "Rusty Nebula BBS", sysopContact: "sysop on the forum", motd: "Welcome aboard.\nBe kind.", signUp: "open" };

  it("names the BBS — through the one config write path, validated", async () => {
    const bearer = owner.accessToken;
    // Before anything is saved: the settings in effect are the defaults.
    expect((await call("admin.site.get", undefined, { bearer })).data).toEqual({ name: "", sysopContact: "", motd: "", signUp: "open", inviteCode: "" });

    const bad = await call("admin.config.set", { scope: "global", key: "site", value: { ...SITE, signUp: "code" } }, { bearer });
    expect(bad.status).toBe(400);
    expect(bad.error!.message).toContain('inviteCode is required when signUp is "code"');

    const saved = await call("admin.config.set", { scope: "global", key: "site", value: SITE }, { bearer });
    expect(saved.status).toBe(200);
    expect(saved.data.version).toBe(1);
    expect((await call("site.info")).data).toEqual({ ...SITE, signUp: "open" });
    expect((await call("auth.methods")).data.local.signUp).toBe(true);
  });

  it("creates the first season with the existing season.create, and setup.status follows", async () => {
    const created = await call(
      "season.create",
      { id: "first-light", name: "First Light", seed: "walk", sectorCount: 60, maxPlayers: 10, durationDays: 30 },
      { bearer: owner.accessToken }
    );
    expect(created.status).toBe(200);
    expect(created.data).toEqual({ seasonId: "first-light", deferred: false });
    expect((await call("setup.status")).data).toEqual({ claimed: true, hasSeason: true, building: false, authMode: "local" });
  });

  it("a second account signs up, joins the season and moves", async () => {
    const signedUp = await call("auth.signUp", { loginName: uniqueLogin("pilot"), password: PASSWORD });
    expect(signedUp.status).toBe(200);
    const bearer = signedUp.data.accessToken as string;
    expect((await call("player.bootstrap", { displayName: "Second Pilot" }, { bearer })).data.created).toBe(true);
    const seasons = await call("season.list", undefined, { bearer });
    expect(seasons.data.map((s: Json) => s.id)).toEqual(["first-light"]);
    const joined = await call("player.joinSeason", { seasonId: "first-light" }, { bearer });
    expect(joined.status).toBe(200);
    const from = joined.data.player.sectorNumber as number;
    const [link] = await db.select().from(sectorLinks).where(sql`${sectorLinks.galaxyId} = 'first-light' and ${sectorLinks.fromSector} = ${from}`);
    const moved = await call("nav.move", { fromSector: from, toSector: link!.toSector }, { bearer });
    expect(moved.status).toBe(200);
    expect((await call("player.me", undefined, { bearer })).data.enrollment.player.sectorNumber).toBe(link!.toSector);
    // An ordinary player: not on the roster, and the claim did not change that for anyone else.
    expect((await call("admin.admins.me", undefined, { bearer })).status).toBe(403);
    expect(await adminCount()).toBe(1);
  });
});

describe("the sign-up policy", () => {
  const INVITE = "friends-of-the-nebula-2026";
  const setSite = (value: Record<string, unknown>) => call("admin.config.set", { scope: "global", key: "site", value }, { bearer: owner.accessToken });

  it("`code`: sign-up needs the invite code, and nothing public gives it away", async () => {
    expect((await setSite({ name: "Rusty Nebula BBS", signUp: "code", inviteCode: INVITE })).status).toBe(200);

    const info = await call("site.info");
    expect(info.data).toEqual({ name: "Rusty Nebula BBS", sysopContact: null, motd: null, signUp: "code" });
    const methods = await call("auth.methods");
    expect(methods.data.local).toMatchObject({ signUp: true, inviteCodeRequired: true });
    const status = await call("setup.status");
    for (const reply of [info, methods, status]) expect(reply.text).not.toContain(INVITE);

    // No code and a wrong code: one answer, and it comes BEFORE the login name is looked at
    // (a taken name and a free one are refused alike).
    const [taken] = await db.select().from(localAccounts).where(eq(localAccounts.uid, owner.uid));
    const refusals = await Promise.all([
      call("auth.signUp", { loginName: uniqueLogin("guest"), password: PASSWORD }),
      call("auth.signUp", { loginName: uniqueLogin("guest"), password: PASSWORD, inviteCode: "not-the-code" }),
      call("auth.signUp", { loginName: uniqueLogin("guest"), password: PASSWORD, inviteCode: `${INVITE} ` }),
      call("auth.signUp", { loginName: taken!.loginName, password: PASSWORD, inviteCode: "not-the-code" }),
    ]);
    for (const reply of refusals) {
      expect(reply.status).toBe(403);
      expect(reply.error!.message).toBe("That invite code is not right. Ask the sysop for the current one.");
    }
    const invited = await call("auth.signUp", { loginName: uniqueLogin("guest"), password: PASSWORD, inviteCode: INVITE });
    expect(invited.status).toBe(200);
  });

  it("wrong invite codes spend the same per-address budget as wrong passwords", async () => {
    const from = freshAddress();
    for (let i = 0; i < AUTH_RATE_LIMITS.auth; i++) {
      expect((await call("auth.signUp", { loginName: uniqueLogin("guess"), password: PASSWORD, inviteCode: `guess-${i}` }, { from })).status).toBe(403);
    }
    expect((await call("auth.signUp", { loginName: uniqueLogin("guess"), password: PASSWORD, inviteCode: INVITE }, { from })).status).toBe(429);
  });

  it("the invite code is for admin and owner only: a viewer's console and the audit log never show it", async () => {
    // A viewer: an ordinary account the owner put on the roster.
    const signedUp = await call("auth.signUp", { loginName: uniqueLogin("viewer"), password: PASSWORD, inviteCode: INVITE });
    const viewer = signedUp.data.accessToken as string;
    await call("player.bootstrap", { displayName: "Console Viewer" }, { bearer: viewer });
    expect((await call("admin.admins.grant", { userId: signedUp.data.uid, role: "viewer" }, { bearer: owner.accessToken })).status).toBe(200);

    const siteRowOf = (reply: Reply) => reply.data.find((row: Json) => row.scope === "global" && row.key === "site");
    const asOwner = await call("admin.config.list", { scope: "global" }, { bearer: owner.accessToken });
    expect(siteRowOf(asOwner).value.inviteCode).toBe(INVITE);
    expect((await call("admin.site.get", undefined, { bearer: owner.accessToken })).data.inviteCode).toBe(INVITE);

    const asViewer = await call("admin.config.list", { scope: "global" }, { bearer: viewer });
    expect(siteRowOf(asViewer).value).toEqual({ name: "Rusty Nebula BBS", signUp: "code", inviteCode: "[hidden]" });
    const history = await call("admin.config.history", { scope: "global", key: "site" }, { bearer: viewer });
    expect(history.data.length).toBeGreaterThanOrEqual(2);
    const audit = await call("admin.audit.list", {}, { bearer: viewer });
    expect(audit.status).toBe(200);
    for (const reply of [asViewer, history, audit]) expect(reply.text).not.toContain(INVITE);
    expect((await call("admin.site.get", undefined, { bearer: viewer })).status).toBe(403);
    // Other keys are shown to a viewer exactly as before.
    expect(asViewer.data.filter((row: Json) => row.key !== "site")).toEqual(asOwner.data.filter((row: Json) => row.key !== "site"));
    // The database's audit rows themselves hold no invite code, for any reader.
    expect(JSON.stringify(await db.select().from(auditLog))).not.toContain(INVITE);
  });

  it("`closed`: nobody signs up, with or without a code — and the claim is the only way an account was ever made without sign-up", async () => {
    expect((await setSite({ name: "Rusty Nebula BBS", signUp: "closed", inviteCode: INVITE })).status).toBe(200);
    expect((await call("site.info")).data.signUp).toBe("closed");
    const methods = await call("auth.methods");
    expect(methods.data.local.signUp).toBe(false);
    expect(methods.data.local.inviteCodeRequired).toBeUndefined();
    for (const input of [{}, { inviteCode: INVITE }]) {
      const reply = await call("auth.signUp", { loginName: uniqueLogin("guest"), password: PASSWORD, ...input });
      expect(reply.status).toBe(403);
      expect(reply.error!.message).toBe("Sign-up is closed on this BBS. Ask the sysop for an account.");
    }
    // Existing accounts still sign in.
    expect((await call("auth.signIn", { loginName: owner.loginName, password: OWNER_PASSWORD })).status).toBe(200);
  });

  it("`open` again: back to how built-in accounts always worked", async () => {
    expect((await setSite({ name: "Rusty Nebula BBS", signUp: "open" })).status).toBe(200);
    expect((await call("auth.methods")).data).toEqual({
      mode: "local",
      local: { signUp: true, loginName: { minLength: 3, maxLength: 24 }, password: { minLength: 10, maxLength: 200 }, refreshTransports: ["cookie", "body"] },
    });
    expect((await call("auth.signUp", { loginName: uniqueLogin("guest"), password: PASSWORD })).status).toBe(200);
  });

  it("without SELF_HOSTED the `site` settings are not consulted at all (built-in accounts as in development)", async () => {
    await setSite({ name: "Rusty Nebula BBS", signUp: "closed" });
    delete process.env.SELF_HOSTED;
    try {
      expect((await call("auth.methods")).data.local.signUp).toBe(true);
      expect((await call("auth.signUp", { loginName: uniqueLogin("dev"), password: PASSWORD })).status).toBe(200);
      expect((await call("site.info")).data).toEqual({ name: "Big Bang Smugglers", sysopContact: null, motd: null, signUp: "open" });
      expect((await call("setup.status")).status).toBe(404);
    } finally {
      process.env.SELF_HOSTED = "1";
    }
  });
});
