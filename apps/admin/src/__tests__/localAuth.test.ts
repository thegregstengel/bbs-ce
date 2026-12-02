/**
 * The console's built-in-accounts wiring (auth/local.ts) against a fake
 * server and fake browser pieces.
 *
 * The session logic itself is the web client's and is tested there
 * (apps/mobile/services/auth/__tests__). What is held HERE is that the
 * console is wired to it correctly: same-origin calls with no bearer, one
 * restore on load, single-flight refresh, and — the point of sharing the
 * code — the SAME cross-tab lock as the game client, so that a console tab
 * and a game tab on one origin never spend the one refresh cookie twice.
 *
 * The fake server models the one rule everything turns on: a refresh token
 * works once, and a second use ends the session.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHANNEL_NAME,
  LEASE_KEY,
  LOCK_NAME,
  browserCrossTabEnvironment,
  createCrossTab,
} from "@web-client/services/auth/crossTab";
import { createLocalAuth } from "@web-client/services/auth/localAuth";
import { createLocalAuthApi } from "@web-client/services/auth/localAuthApi";
import { createLocalConsoleAuth } from "../auth/local.js";
import type { ConsoleAuth, ConsoleUser } from "../auth/types.js";

const ORIGIN = "https://bbs.example";
const HOUR = 60 * 60 * 1000;

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  credentials: string;
}

/** One server, one cookie jar (the browser profile's). */
function fakeServer() {
  const state = {
    calls: [] as Call[],
    /** The refresh token in the cookie jar, or null. */
    cookie: null as string | null,
    account: { uid: "l_sysop", loginName: "sysop", password: "correct horse battery" },
    minted: 0,
    spent: new Set<string>(),
    /** A refresh arrived carrying a token that had already been used. */
    reuseDetected: false,
    latencyMs: 5,
    /** The account's sessions were revoked on the server (console sign-out, disable). */
    revoked: false,
  };
  const session = () => {
    state.minted += 1;
    state.cookie = `refresh-${state.minted}`;
    return {
      uid: state.account.uid,
      loginName: state.account.loginName,
      accessToken: `access-${state.minted}`,
      accessTokenExpiresAt: new Date(Date.now() + HOUR).toISOString(),
      refreshToken: null,
      refreshTokenExpiresAt: new Date(Date.now() + 60 * 24 * HOUR).toISOString(),
    };
  };
  const ok = (data: unknown) => ({ status: 200, body: { result: { data } } });
  const refuse = (status: number, code: string, message: string) => ({ status, body: { error: { message, data: { code } } } });

  const fetch = vi.fn(async (url: string, init: { method: string; headers: Record<string, string>; body?: string; credentials: string }) => {
    const call: Call = { url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined, credentials: init.credentials };
    state.calls.push(call);
    const procedure = new URL(url).pathname.replace("/trpc/", "");
    // The browser attaches the cookie when the request leaves.
    const sent = state.cookie;
    await new Promise((resolve) => setTimeout(resolve, state.latencyMs));

    let answer: { status: number; body: unknown };
    if (procedure === "auth.methods") {
      answer = ok({ mode: "local", local: { signUp: true, loginName: { minLength: 3, maxLength: 24 }, password: { minLength: 10, maxLength: 200 }, refreshTransports: ["cookie", "body"] } });
    } else if (procedure === "auth.signIn") {
      const input = call.body as { loginName: string; password: string };
      answer =
        input.loginName === state.account.loginName && input.password === state.account.password
          ? ((state.revoked = false), ok(session()))
          : refuse(401, "UNAUTHORIZED", "Wrong login name or password.");
    } else if (procedure === "auth.refresh") {
      if (!sent || state.revoked) {
        answer = refuse(401, "UNAUTHORIZED", "Your session has ended. Please sign in again.");
      } else if (state.spent.has(sent)) {
        // Reuse: the server ends the session for everyone.
        state.reuseDetected = true;
        state.cookie = null;
        answer = refuse(401, "UNAUTHORIZED", "Your session has ended. Please sign in again.");
      } else {
        state.spent.add(sent);
        answer = ok(session());
      }
    } else if (procedure === "auth.signOut") {
      state.cookie = null;
      answer = ok({ signedOut: true });
    } else {
      answer = refuse(404, "NOT_FOUND", "no such procedure");
    }
    return {
      status: answer.status,
      headers: { get: (name: string) => (name.toLowerCase() === "date" ? new Date().toUTCString() : null) },
      text: async () => JSON.stringify(answer.body),
    };
  });

  return { state, fetch, callsTo: (procedure: string) => state.calls.filter((c) => c.url.endsWith(`/trpc/${procedure}`)) };
}

/** `navigator.locks`: one holder per name at a time; records every name asked for. */
function fakeLocks() {
  const names: string[] = [];
  const tails = new Map<string, Promise<unknown>>();
  return {
    names,
    manager: {
      request<T>(name: string, callback: () => Promise<T>): Promise<T> {
        names.push(name);
        const run = (tails.get(name) ?? Promise.resolve()).then(callback, callback);
        tails.set(name, run.catch(() => undefined));
        return run;
      },
    },
  };
}

function fakeStorage() {
  const map = new Map<string, string>();
  const keysWritten: string[] = [];
  return {
    keysWritten,
    storage: {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        keysWritten.push(key);
        map.set(key, value);
      },
      removeItem: (key: string) => void map.delete(key),
    },
  };
}

/** `BroadcastChannel`: every other instance with the same name hears a message. */
function fakeChannels() {
  const names: string[] = [];
  const open: { name: string; onmessage: ((event: { data: unknown }) => void) | null }[] = [];
  class Channel {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    constructor(readonly name: string) {
      names.push(name);
      open.push(this);
    }
    postMessage(message: unknown): void {
      for (const other of open) {
        if (other !== this && other.name === this.name) queueMicrotask(() => other.onmessage?.({ data: message }));
      }
    }
  }
  return { names, Channel };
}

/** A game-client tab on the same origin: the web client's own code, the same browser pieces. */
function gameClientTab(): ConsoleAuth {
  return createLocalAuth({
    api: createLocalAuthApi({ baseUrl: () => ORIGIN }),
    crossTab: createCrossTab(browserCrossTabEnvironment()),
  });
}

function watch(auth: ConsoleAuth) {
  const seen: (ConsoleUser | null)[] = [];
  auth.onChange((user) => seen.push(user));
  return seen;
}

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
async function ready(auth: ConsoleAuth) {
  await auth.getIdToken(); // waits for the restore
  await settle(0);
}

let server: ReturnType<typeof fakeServer>;
let locks: ReturnType<typeof fakeLocks>;
let storage: ReturnType<typeof fakeStorage>;
let channels: ReturnType<typeof fakeChannels>;

function browser(pieces: { locks: boolean; storage: boolean } = { locks: true, storage: true }) {
  vi.stubGlobal("location", { origin: ORIGIN, protocol: "https:", hostname: "bbs.example" });
  vi.stubGlobal("fetch", server.fetch);
  vi.stubGlobal("navigator", pieces.locks ? { locks: locks.manager } : {});
  vi.stubGlobal("localStorage", pieces.storage ? storage.storage : undefined);
  vi.stubGlobal("BroadcastChannel", channels.Channel);
}

beforeEach(() => {
  server = fakeServer();
  locks = fakeLocks();
  storage = fakeStorage();
  channels = fakeChannels();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the shared names", () => {
  it("are the web client's, to the letter", () => {
    // Imported from the web client's module, so they cannot drift — and
    // pinned, so a rename there is a deliberate, visible change for both apps.
    expect(LOCK_NAME).toBe("bbs-auth-cookie");
    expect(LEASE_KEY).toBe("bbs.auth.lease");
    expect(CHANNEL_NAME).toBe("bbs-auth");
  });
});

describe("page load", () => {
  it("no cookie: one auth.refresh to the page's own origin, no bearer, then signed out", async () => {
    browser();
    const auth = createLocalConsoleAuth();
    const seen = watch(auth);
    await ready(auth);

    expect(auth.mode).toBe("local");
    expect(seen).toEqual([null]);
    expect(server.state.calls).toHaveLength(1);
    const [call] = server.state.calls;
    expect(call?.url).toBe(`${ORIGIN}/trpc/auth.refresh`);
    expect(call?.method).toBe("POST");
    expect(call?.credentials).toBe("same-origin");
    expect(Object.keys(call?.headers ?? {}).map((h) => h.toLowerCase())).not.toContain("authorization");
  });

  it("a cookie from an earlier visit (or from the game tab): restored with exactly one refresh", async () => {
    browser();
    server.state.cookie = "refresh-from-before";
    const auth = createLocalConsoleAuth();
    const seen = watch(auth);
    await ready(auth);

    expect(seen).toHaveLength(1);
    expect(seen[0]?.loginName).toBe("sysop");
    expect(seen[0]?.providerIds).toEqual(["local"]);
    expect(server.callsTo("auth.refresh")).toHaveLength(1);
    expect(await auth.getIdToken()).toBe("access-1");
    expect(await auth.getAppCheckToken()).toBeNull();
  });
});

describe("sign-in and sign-out", () => {
  it("sign-in sends the login name and password once, to the page's origin, cookie transport", async () => {
    browser();
    const auth = createLocalConsoleAuth();
    const seen = watch(auth);
    await ready(auth);

    await auth.signInWithPassword("sysop", "correct horse battery");
    const [call] = server.callsTo("auth.signIn");
    expect(server.callsTo("auth.signIn")).toHaveLength(1);
    expect(call?.url).toBe(`${ORIGIN}/trpc/auth.signIn`);
    expect(call?.body).toEqual({ loginName: "sysop", password: "correct horse battery" }); // no refreshTransport = cookie
    expect(call?.credentials).toBe("same-origin");
    expect(seen.at(-1)?.uid).toBe("l_sysop");
    expect(await auth.getIdToken()).toBe("access-1");
  });

  it("a wrong password: the server's sentence, one request, nothing retried, still signed out", async () => {
    browser();
    const auth = createLocalConsoleAuth();
    await ready(auth);
    await expect(auth.signInWithPassword("sysop", "nope")).rejects.toThrow("Wrong login name or password.");
    expect(server.callsTo("auth.signIn")).toHaveLength(1);
    expect(server.callsTo("auth.refresh")).toHaveLength(1); // the page-load one only
    expect(auth.currentUser).toBeNull();
  });

  it("sign-out calls the server, forgets the token, and Google sign-in is not offered", async () => {
    browser();
    const auth = createLocalConsoleAuth();
    const seen = watch(auth);
    await ready(auth);
    await auth.signInWithPassword("sysop", "correct horse battery");

    await auth.signOut();
    expect(server.callsTo("auth.signOut")).toHaveLength(1);
    expect(server.state.cookie).toBeNull();
    expect(seen.at(-1)).toBeNull();
    expect(await auth.getIdToken()).toBeNull();
    await expect(auth.signInWithGoogle()).rejects.toThrow();
  });
});

describe("refresh", () => {
  it("is single-flight: many callers at once share one auth.refresh", async () => {
    browser();
    const auth = createLocalConsoleAuth();
    await ready(auth);
    await auth.signInWithPassword("sysop", "correct horse battery");

    const tokens = await Promise.all([auth.getIdToken(true), auth.getIdToken(true), auth.getIdToken(true), auth.getIdToken(true)]);
    expect(new Set(tokens)).toEqual(new Set(["access-2"]));
    expect(server.callsTo("auth.refresh")).toHaveLength(2); // page load + this one
    expect(server.state.reuseDetected).toBe(false);
  });

  it("happens by itself before the access token expires, and not before", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    browser();
    const auth = createLocalConsoleAuth();
    await ready(auth);
    await auth.signInWithPassword("sysop", "correct horse battery");
    const before = server.callsTo("auth.refresh").length;

    vi.setSystemTime(Date.now() + 30 * 60 * 1000);
    expect(await auth.getIdToken()).toBe("access-1");
    expect(server.callsTo("auth.refresh")).toHaveLength(before);

    vi.setSystemTime(Date.now() + 27 * 60 * 1000); // 57 minutes in: inside the 5-minute margin
    expect(await auth.getIdToken()).toBe("access-2");
    expect(server.callsTo("auth.refresh")).toHaveLength(before + 1);
  });

  it("a server that says no (signed out by an admin, disabled): signed out, and no retry storm", async () => {
    browser();
    const auth = createLocalConsoleAuth();
    const seen = watch(auth);
    await ready(auth);
    await auth.signInWithPassword("sysop", "correct horse battery");
    const before = server.state.calls.length;

    server.state.revoked = true;
    expect(await auth.getIdToken(true)).toBeNull();
    expect(seen.at(-1)).toBeNull();
    expect(server.state.calls).toHaveLength(before + 1);

    // Everything that asks afterwards gets "nobody is signed in" without a request.
    await Promise.all([auth.getIdToken(), auth.getIdToken(true), auth.getIdToken(true)]);
    expect(server.state.calls).toHaveLength(before + 1);
  });
});

describe("one cookie, one lock — a console tab and a game tab on the same origin", () => {
  it("every cookie-touching call takes the Web Lock named bbs-auth-cookie", async () => {
    browser();
    const auth = createLocalConsoleAuth();
    await ready(auth);
    await auth.signInWithPassword("sysop", "correct horse battery");
    await auth.getIdToken(true);
    await auth.signOut();

    // restore, sign-in, refresh, sign-out
    expect(locks.names).toEqual([LOCK_NAME, LOCK_NAME, LOCK_NAME, LOCK_NAME]);
    expect(locks.names.every((name) => name === "bbs-auth-cookie")).toBe(true);
    expect(channels.names).toEqual([CHANNEL_NAME]);
  });

  it("both tabs refresh at the same moment: they take turns, and neither is signed out", async () => {
    browser();
    server.state.cookie = "refresh-from-before";
    server.state.latencyMs = 20;
    const consoleTab = createLocalConsoleAuth();
    const gameTab = gameClientTab();
    await Promise.all([ready(consoleTab), ready(gameTab)]);

    const [a, b] = await Promise.all([consoleTab.getIdToken(true), gameTab.getIdToken(true)]);
    expect(server.state.reuseDetected).toBe(false);
    expect(a).toMatch(/^access-/);
    expect(b).toMatch(/^access-/);
    expect(a).not.toBe(b); // each tab holds its own access token
    expect(consoleTab.currentUser?.uid).toBe("l_sysop");
    expect(gameTab.currentUser?.uid).toBe("l_sysop");
  });

  it("CONTROL — with no lock at all, the same two refreshes end the session (this is what the lock prevents)", async () => {
    browser({ locks: false, storage: false });
    server.state.cookie = "refresh-from-before";
    server.state.latencyMs = 20;
    const consoleTab = createLocalConsoleAuth();
    await ready(consoleTab);
    const gameTab = gameClientTab();
    await ready(gameTab);

    await Promise.all([consoleTab.getIdToken(true), gameTab.getIdToken(true)]);
    expect(server.state.reuseDetected).toBe(true);
  });

  it("plain HTTP (no Web Locks): the storage lease under bbs.auth.lease does the same job", async () => {
    browser({ locks: false, storage: true });
    server.state.cookie = "refresh-from-before";
    server.state.latencyMs = 20;
    const consoleTab = createLocalConsoleAuth();
    await ready(consoleTab);
    const gameTab = gameClientTab();
    await ready(gameTab);

    await Promise.all([consoleTab.getIdToken(true), gameTab.getIdToken(true)]);
    expect(server.state.reuseDetected).toBe(false);
    expect(consoleTab.currentUser?.uid).toBe("l_sysop");
    expect(gameTab.currentUser?.uid).toBe("l_sysop");
    expect(storage.keysWritten.length).toBeGreaterThan(0);
    expect(new Set(storage.keysWritten)).toEqual(new Set([LEASE_KEY]));
    expect(LEASE_KEY).toBe("bbs.auth.lease");
    expect(locks.names).toEqual([]);
  });

  it("signing out in the game tab signs the console out — without the console spending a request", async () => {
    browser();
    server.state.cookie = "refresh-from-before";
    const consoleTab = createLocalConsoleAuth();
    const gameTab = gameClientTab();
    const seen = watch(consoleTab);
    await Promise.all([ready(consoleTab), ready(gameTab)]);
    const refreshes = server.callsTo("auth.refresh").length;

    await gameTab.signOut();
    await settle();
    expect(seen.at(-1)).toBeNull();
    expect(consoleTab.currentUser).toBeNull();
    expect(server.callsTo("auth.signOut")).toHaveLength(1);
    expect(server.callsTo("auth.refresh")).toHaveLength(refreshes);
    expect(await consoleTab.getIdToken(true)).toBeNull();
    expect(server.callsTo("auth.refresh")).toHaveLength(refreshes);
  });

  it("signing out in the console signs the game tab out", async () => {
    browser();
    server.state.cookie = "refresh-from-before";
    const consoleTab = createLocalConsoleAuth();
    const gameTab = gameClientTab();
    const seen = watch(gameTab);
    await Promise.all([ready(consoleTab), ready(gameTab)]);
    const refreshes = server.callsTo("auth.refresh").length;

    await consoleTab.signOut();
    await settle();
    expect(seen.at(-1)).toBeNull();
    expect(server.callsTo("auth.signOut")).toHaveLength(1);
    expect(server.callsTo("auth.refresh")).toHaveLength(refreshes);
  });

  it("signing in at the console brings a signed-out game tab along (one refresh for its own token)", async () => {
    browser();
    const consoleTab = createLocalConsoleAuth();
    const gameTab = gameClientTab();
    const seen = watch(gameTab);
    await Promise.all([ready(consoleTab), ready(gameTab)]);

    await consoleTab.signInWithPassword("sysop", "correct horse battery");
    await settle(60);
    expect(seen.at(-1)?.uid).toBe("l_sysop");
    expect(server.state.reuseDetected).toBe(false);
  });
});
