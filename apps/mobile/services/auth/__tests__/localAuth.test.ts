/**
 * The built-in-accounts facade (services/auth/localAuth.ts), against a fake
 * `auth.*` API and a fake clock.
 *
 * The fake API models the ONE server behaviour everything here turns on: a
 * refresh token works once. `refresh()` calls that overlap are counted, and
 * the tests assert there are none.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCrossTab, type BroadcastChannelLike, type CrossTab, type LockManagerLike } from "../crossTab";
import { createLocalAuth, LOCAL_CAPABILITIES } from "../localAuth";
import { LocalAuthError, type LocalAuthApi, type LocalSessionResult } from "../localAuthApi";
import type { AuthUser } from "../types";

const HOUR = 60 * 60 * 1000;

function sessionResult(uid: string, loginName: string, token: string, ttl = HOUR): LocalSessionResult {
  return {
    session: {
      uid,
      loginName,
      accessToken: token,
      accessTokenExpiresAt: new Date(Date.now() + ttl).toISOString(),
      refreshToken: null,
      refreshTokenExpiresAt: new Date(Date.now() + 60 * 24 * HOUR).toISOString(),
    },
    accessTokenTtlMs: ttl,
  };
}

const unauthorized = (message = "Your session has ended. Please sign in again.") =>
  new LocalAuthError("unauthorized", message, "UNAUTHORIZED");
const offline = () => new LocalAuthError("network", "Could not reach the server.");

/**
 * A server with one cookie jar. `cookie` is who the browser's cookie belongs
 * to (null = no cookie). Every refresh mints `access-<n>`.
 */
function fakeServer(initialCookie: { uid: string; loginName: string } | null = null) {
  const state = {
    cookie: initialCookie,
    minted: 0,
    refreshCalls: 0,
    refreshesInFlight: 0,
    overlappingRefreshes: 0,
    /** Set to make the next calls fail. */
    refreshFails: null as null | (() => Error),
    signOutFails: null as null | (() => Error),
    latencyMs: 0,
    accounts: new Map<string, { uid: string; password: string }>([["reynolds", { uid: "l_mal", password: "serenity-valley" }]]),
  };
  const wait = () => (state.latencyMs > 0 ? new Promise((r) => setTimeout(r, state.latencyMs)) : Promise.resolve());
  const mint = (uid: string, loginName: string) => sessionResult(uid, loginName, `access-${++state.minted}`);

  const api: LocalAuthApi = {
    methods: vi.fn(async () => ({ mode: "local" as const, local: null })),
    signUp: vi.fn(async ({ loginName, password }) => {
      await wait();
      if (state.accounts.has(loginName)) throw new LocalAuthError("conflict", "That login name is taken. Please choose another.", "CONFLICT");
      const uid = `l_${loginName}`;
      state.accounts.set(loginName, { uid, password });
      state.cookie = { uid, loginName };
      return mint(uid, loginName);
    }),
    signIn: vi.fn(async ({ loginName, password }) => {
      await wait();
      const account = state.accounts.get(loginName);
      if (!account || account.password !== password) throw unauthorized("Wrong login name or password.");
      state.cookie = { uid: account.uid, loginName };
      return mint(account.uid, loginName);
    }),
    refresh: vi.fn(async () => {
      state.refreshCalls += 1;
      state.refreshesInFlight += 1;
      if (state.refreshesInFlight > 1) state.overlappingRefreshes += 1;
      try {
        await wait();
        if (state.refreshFails) throw state.refreshFails();
        if (!state.cookie) throw unauthorized();
        return mint(state.cookie.uid, state.cookie.loginName);
      } finally {
        state.refreshesInFlight -= 1;
      }
    }),
    signOut: vi.fn(async () => {
      await wait();
      if (state.signOutFails) throw state.signOutFails();
      state.cookie = null;
    }),
  };
  return { api, state };
}

function sharedLocks(): LockManagerLike {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    request<T>(_name: string, callback: () => Promise<T>): Promise<T> {
      const run = tail.then(callback, callback);
      tail = run.catch(() => undefined);
      return run;
    },
  };
}

function sharedBus() {
  const channels: BroadcastChannelLike[] = [];
  const posted: unknown[] = [];
  return {
    posted,
    create: (): BroadcastChannelLike => {
      const channel: BroadcastChannelLike = {
        onmessage: null,
        postMessage(message) {
          posted.push(message);
          for (const other of channels) if (other !== channel) other.onmessage?.({ data: message });
        },
      };
      channels.push(channel);
      return channel;
    },
  };
}

const soloTab = (): CrossTab => createCrossTab({});
const settle = () => vi.advanceTimersByTimeAsync(0);

function make(server: ReturnType<typeof fakeServer>, crossTab: CrossTab = soloTab()) {
  const warnings: string[] = [];
  const facade = createLocalAuth({ api: server.api, crossTab, onWarning: (message) => warnings.push(message) });
  return { facade, warnings };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-13T12:00:00.000Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("what it says about itself", () => {
  it("is the local mode: password sign-in and sign-up by login name; no Google, no email flows", () => {
    const { facade } = make(fakeServer());
    expect(facade.mode).toBe("local");
    expect(facade.capabilities).toEqual({
      googleSignIn: false,
      passwordSignIn: true,
      passwordSignUp: true,
      identifierKind: "loginName",
      emailVerification: false,
      passwordResetEmail: false,
      updateDisplayName: true,
      changePassword: true,
      resetCode: true,
    });
    expect(facade.capabilities).toBe(LOCAL_CAPABILITIES);
  });

  it("the operations it cannot do reject; the App Check token is always null", async () => {
    const { facade } = make(fakeServer());
    await expect(facade.signInWithGoogle()).rejects.toThrow(/not available/);
    await expect(facade.sendEmailVerification()).rejects.toThrow(/not available/);
    await expect(facade.sendPasswordResetEmail("a@b.c")).rejects.toThrow(/not available/);
    expect(await facade.getAppCheckToken()).toBeNull();
  });
});

describe("page load: restoring the session from the cookie", () => {
  it("cookie valid → one refresh, then ONE initial callback with the user", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    const { facade } = make(server);
    const listener = vi.fn();
    facade.onChange(listener);

    expect(facade.currentUser).toBeNull(); // not known yet
    expect(listener).not.toHaveBeenCalled();
    await settle();

    expect(server.state.refreshCalls).toBe(1);
    expect(listener).toHaveBeenCalledTimes(1);
    const user = listener.mock.calls[0]![0] as AuthUser;
    expect(user).toEqual({
      uid: "l_mal",
      email: null,
      displayName: "reynolds",
      emailVerified: false,
      providerIds: ["local"],
      loginName: "reynolds",
    });
    expect(facade.currentUser).toBe(user);
    expect(await facade.getIdToken()).toBe("access-1");
    expect(server.state.refreshCalls).toBe(1); // the restore's token is used as it is
  });

  it("no cookie → one refresh, then ONE initial callback with null", async () => {
    const server = fakeServer(null);
    const { facade, warnings } = make(server);
    const listener = vi.fn();
    facade.onChange(listener);
    await settle();
    expect(server.state.refreshCalls).toBe(1);
    expect(listener.mock.calls).toEqual([[null]]);
    expect(await facade.getIdToken()).toBeNull();
    expect(warnings).toEqual([]); // "no session" is not a problem to report
  });

  it("cookie rejected (expired / revoked / account disabled) → signed out, no second attempt", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    server.state.refreshFails = () => new LocalAuthError("forbidden", "This account has been disabled.", "FORBIDDEN");
    const { facade } = make(server);
    const listener = vi.fn();
    facade.onChange(listener);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(listener.mock.calls).toEqual([[null]]);
    expect(await facade.getIdToken()).toBeNull();
    expect(await facade.getIdToken(true)).toBeNull();
    expect(server.state.refreshCalls).toBe(1);
  });

  it("server unreachable → starts signed out, says so once, and does not loop", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    server.state.refreshFails = offline;
    const { facade, warnings } = make(server);
    const listener = vi.fn();
    facade.onChange(listener);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(listener.mock.calls).toEqual([[null]]);
    expect(server.state.refreshCalls).toBe(1);
    expect(warnings).toHaveLength(1);
  });

  it("a server that does not run built-in accounts → signed out, quietly", async () => {
    const server = fakeServer(null);
    server.state.refreshFails = () => new LocalAuthError("unavailable", "This server does not use built-in accounts.", "PRECONDITION_FAILED");
    const { facade, warnings } = make(server);
    const listener = vi.fn();
    facade.onChange(listener);
    await settle();
    expect(listener.mock.calls).toEqual([[null]]);
    expect(warnings).toEqual([]);
  });

  it("getIdToken asked before the restore finishes waits for it", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    server.state.latencyMs = 200;
    const { facade } = make(server);
    const token = facade.getIdToken();
    await vi.advanceTimersByTimeAsync(250);
    expect(await token).toBe("access-1");
    expect(server.state.refreshCalls).toBe(1);
  });
});

describe("listeners", () => {
  it("a listener added after the restore gets exactly one initial callback, asynchronously", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    const { facade } = make(server);
    await settle();
    const late = vi.fn();
    facade.onChange(late);
    expect(late).not.toHaveBeenCalled();
    await settle();
    expect(late).toHaveBeenCalledTimes(1);
    expect(late.mock.calls[0]![0]).toBe(facade.currentUser);
  });

  it("a change that lands before a late listener's initial callback is not delivered twice", async () => {
    const server = fakeServer(null);
    const { facade } = make(server);
    await settle();
    const signIn = facade.signInWithPassword("reynolds", "serenity-valley");
    await settle(); // the sign-in has completed and emitted
    await signIn;
    const late = vi.fn();
    facade.onChange(late);
    await settle();
    expect(late).toHaveBeenCalledTimes(1);
  });

  it("sign-in and sign-out each call every listener once; a token refresh calls none", async () => {
    const server = fakeServer(null);
    const { facade } = make(server);
    const listener = vi.fn();
    facade.onChange(listener);
    await settle();
    expect(listener.mock.calls).toEqual([[null]]);

    await facade.signInWithPassword("reynolds", "serenity-valley");
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener.mock.calls[1]![0]).toMatchObject({ uid: "l_mal" });

    await facade.getIdToken(true);
    await facade.getIdToken(true);
    expect(listener).toHaveBeenCalledTimes(2);

    await facade.signOut();
    expect(listener).toHaveBeenCalledTimes(3);
    expect(listener.mock.calls[2]![0]).toBeNull();
  });

  it("an unsubscribed listener hears nothing more — including an initial callback it had not had yet", async () => {
    const server = fakeServer(null);
    const { facade } = make(server);
    const early = vi.fn();
    const stopEarly = facade.onChange(early);
    stopEarly();
    await settle();
    expect(early).not.toHaveBeenCalled();

    const late = vi.fn();
    facade.onChange(late)();
    await settle();
    expect(late).not.toHaveBeenCalled();
  });

  it("one listener throwing does not stop the others", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const server = fakeServer(null);
    const { facade } = make(server);
    const good = vi.fn();
    facade.onChange(() => {
      throw new Error("listener bug");
    });
    facade.onChange(good);
    await settle();
    expect(good).toHaveBeenCalledWith(null);
    spy.mockRestore();
  });
});

describe("sign-up and sign-in", () => {
  it("sign-up creates the account, signs it in, and labels the user with the chosen captain name", async () => {
    const server = fakeServer(null);
    const { facade } = make(server);
    await settle();
    await facade.signUpWithPassword({ identifier: "zoe", password: "browncoat-forever", displayName: "Zoe Washburne" });
    expect(server.api.signUp).toHaveBeenCalledWith({ loginName: "zoe", password: "browncoat-forever" });
    expect(facade.currentUser).toMatchObject({ uid: "l_zoe", loginName: "zoe", displayName: "Zoe Washburne", providerIds: ["local"] });
    expect(await facade.getIdToken()).toBe("access-1");
  });

  it("a taken login name: the server's sentence reaches the caller and nobody is signed in", async () => {
    const server = fakeServer(null);
    const { facade } = make(server);
    await settle();
    await expect(facade.signUpWithPassword({ identifier: "reynolds", password: "a-long-password" })).rejects.toMatchObject({
      kind: "conflict",
      message: "That login name is taken. Please choose another.",
    });
    expect(facade.currentUser).toBeNull();
  });

  it("sign-in: the token is the one the server just issued — no refresh spent on it", async () => {
    const server = fakeServer(null);
    const { facade } = make(server);
    await settle();
    const before = server.state.refreshCalls;
    await facade.signInWithPassword("reynolds", "serenity-valley");
    expect(await facade.getIdToken()).toBe("access-1");
    expect(server.state.refreshCalls).toBe(before);
    expect(facade.currentUser?.displayName).toBe("reynolds"); // the login name, until a captain is known
  });

  it("wrong credentials: UNAUTHORIZED reaches the caller, ONE request, still signed out, no callback", async () => {
    const server = fakeServer(null);
    const { facade } = make(server);
    const listener = vi.fn();
    facade.onChange(listener);
    await settle();
    await expect(facade.signInWithPassword("reynolds", "wrong")).rejects.toMatchObject({
      kind: "unauthorized",
      message: "Wrong login name or password.",
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.api.signIn).toHaveBeenCalledTimes(1);
    expect(server.state.refreshCalls).toBe(1); // the page-load restore, nothing since
    expect(listener.mock.calls).toEqual([[null]]);
    expect(await facade.getIdToken()).toBeNull();
  });

  it("wrong credentials while signed in leave the current session alone", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    const { facade } = make(server);
    await settle();
    await expect(facade.signInWithPassword("reynolds", "wrong")).rejects.toBeInstanceOf(LocalAuthError);
    expect(facade.currentUser?.uid).toBe("l_mal");
    expect(await facade.getIdToken()).toBe("access-1");
  });
});

describe("the display name is a live view", () => {
  it("updateDisplayName changes the SAME user object in place, with no server call and no callback", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    const { facade } = make(server);
    const listener = vi.fn();
    facade.onChange(listener);
    await settle();
    const held = facade.currentUser!;
    expect(held.displayName).toBe("reynolds");

    await facade.updateDisplayName("  Captain Tightpants ");
    expect(held.displayName).toBe("Captain Tightpants");
    expect(facade.currentUser).toBe(held);
    expect(held.loginName).toBe("reynolds"); // never changes
    expect(listener).toHaveBeenCalledTimes(1);
    expect(await facade.reloadUser()).toBe(held);
  });

  it("a token refresh keeps the user object and its captain name", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    const { facade } = make(server);
    await settle();
    const held = facade.currentUser!;
    await facade.updateDisplayName("Mal");
    await facade.getIdToken(true);
    expect(facade.currentUser).toBe(held);
    expect(held.displayName).toBe("Mal");
  });

  it("another account signing in starts from its own login name", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    server.state.accounts.set("zoe", { uid: "l_zoe", password: "browncoat-forever" });
    const { facade } = make(server);
    await settle();
    await facade.updateDisplayName("Mal");
    await facade.signInWithPassword("zoe", "browncoat-forever");
    expect(facade.currentUser).toMatchObject({ uid: "l_zoe", displayName: "zoe" });
  });

  it("rejects when nobody is signed in", async () => {
    const { facade } = make(fakeServer(null));
    await settle();
    await expect(facade.updateDisplayName("Nobody")).rejects.toThrow(/nobody is signed in/);
  });
});

describe("keeping the access token current", () => {
  it("uses the token until shortly before it expires, then refreshes first", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    const { facade } = make(server);
    await settle();

    await vi.advanceTimersByTimeAsync(54 * 60_000); // 6 minutes left
    expect(await facade.getIdToken()).toBe("access-1");
    expect(server.state.refreshCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(2 * 60_000); // 4 minutes left: inside the margin
    expect(await facade.getIdToken()).toBe("access-2");
    expect(server.state.refreshCalls).toBe(2);
    expect(await facade.getIdToken()).toBe("access-2");
    expect(server.state.refreshCalls).toBe(2);
  });

  it("a page that slept past the expiry refreshes on the next request, not before", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    const { facade } = make(server);
    await settle();
    await vi.advanceTimersByTimeAsync(8 * HOUR);
    expect(server.state.refreshCalls).toBe(1); // no timer ran a refresh nobody needed
    expect(await facade.getIdToken()).toBe("access-2");
  });

  it("forceRefresh always gets a new one", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    const { facade } = make(server);
    await settle();
    expect(await facade.getIdToken(true)).toBe("access-2");
    expect(await facade.getIdToken(true)).toBe("access-3");
    expect(await facade.getIdToken()).toBe("access-3");
  });

  it("SINGLE FLIGHT: many concurrent getIdToken calls on an expiring token cost one refresh", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    const { facade } = make(server);
    await settle();
    server.state.latencyMs = 150;
    await vi.advanceTimersByTimeAsync(58 * 60_000);

    const calls = [facade.getIdToken(), facade.getIdToken(), facade.getIdToken(true), facade.getIdToken(), facade.getIdToken()];
    await vi.advanceTimersByTimeAsync(1_000);
    const tokens = await Promise.all(calls);

    expect(new Set(tokens)).toEqual(new Set(["access-2"]));
    expect(server.state.refreshCalls).toBe(2); // the restore + one
    expect(server.state.overlappingRefreshes).toBe(0);
  });

  it("a short-lived token refreshes at a quarter of its life left, not five minutes", async () => {
    const server = fakeServer(null);
    const minute = 60_000;
    (server.api.signIn as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => sessionResult("l_mal", "reynolds", "short", 2 * minute));
    server.state.cookie = { uid: "l_mal", loginName: "reynolds" };
    const { facade } = make(server);
    await settle(); // restore: access-1
    await facade.signInWithPassword("reynolds", "serenity-valley"); // token "short", 2 minutes
    await vi.advanceTimersByTimeAsync(80_000);
    expect(await facade.getIdToken()).toBe("short");
    await vi.advanceTimersByTimeAsync(20_000); // 20 s left of 120 s
    expect(await facade.getIdToken()).toBe("access-2");
  });
});

describe("when a refresh fails", () => {
  it("the server says the session is over → signed out, listeners told once, no retry storm", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    const { facade } = make(server);
    const listener = vi.fn();
    facade.onChange(listener);
    await settle();

    server.state.cookie = null; // expired, or ended from the console
    await vi.advanceTimersByTimeAsync(58 * 60_000);
    const tokens = await Promise.all([facade.getIdToken(), facade.getIdToken(), facade.getIdToken()]);
    expect(tokens).toEqual([null, null, null]);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener.mock.calls[1]![0]).toBeNull();
    expect(facade.currentUser).toBeNull();

    const callsSoFar = server.state.refreshCalls;
    for (let i = 0; i < 20; i += 1) expect(await facade.getIdToken()).toBeNull();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(server.state.refreshCalls).toBe(callsSoFar);
  });

  it("the server cannot be reached and the token is still good → keep using it, and space the attempts out", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    const { facade } = make(server);
    const listener = vi.fn();
    facade.onChange(listener);
    await settle();
    await vi.advanceTimersByTimeAsync(57 * 60_000); // inside the margin, 3 minutes left
    server.state.refreshFails = offline;

    for (let i = 0; i < 10; i += 1) expect(await facade.getIdToken()).toBe("access-1");
    expect(server.state.refreshCalls).toBe(2); // one attempt for ten requests
    expect(facade.currentUser?.uid).toBe("l_mal"); // NOT signed out
    expect(listener).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(6_000);
    expect(await facade.getIdToken()).toBe("access-1");
    expect(server.state.refreshCalls).toBe(3);

    server.state.refreshFails = null; // back
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await facade.getIdToken()).toBe("access-2");
  });

  it("the server cannot be reached and the token has expired → the request fails; it never goes out without a bearer", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    const { facade } = make(server);
    await settle();
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    server.state.refreshFails = offline;

    await expect(facade.getIdToken()).rejects.toMatchObject({ kind: "network" });
    await expect(facade.getIdToken()).rejects.toMatchObject({ kind: "network" });
    await expect(facade.getIdToken()).rejects.toMatchObject({ kind: "network" });
    expect(server.state.refreshCalls).toBe(2); // spaced: one attempt
    expect(facade.currentUser?.uid).toBe("l_mal"); // still the session; the cookie was not spent

    server.state.refreshFails = null;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await facade.getIdToken()).toBe("access-2");
  });

  it("forceRefresh rejects when the server cannot be reached, even with a good token", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    const { facade } = make(server);
    await settle();
    server.state.refreshFails = offline;
    await expect(facade.getIdToken(true)).rejects.toMatchObject({ kind: "network" });
    expect(await facade.getIdToken()).toBe("access-1");
  });
});

describe("sign-out", () => {
  it("calls auth.signOut, forgets the token, and tells listeners", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    const { facade } = make(server);
    const listener = vi.fn();
    facade.onChange(listener);
    await settle();
    await facade.signOut();
    expect(server.api.signOut).toHaveBeenCalledTimes(1);
    expect(server.state.cookie).toBeNull();
    expect(facade.currentUser).toBeNull();
    expect(await facade.getIdToken()).toBeNull();
    expect(listener.mock.calls.map((c) => c[0]?.uid ?? null)).toEqual(["l_mal", null]);
  });

  it("if the server could not be told, the player is NOT shown as signed out (the cookie is still live)", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    const { facade } = make(server);
    const listener = vi.fn();
    facade.onChange(listener);
    await settle();
    server.state.signOutFails = offline;
    await expect(facade.signOut()).rejects.toMatchObject({ kind: "network" });
    expect(facade.currentUser?.uid).toBe("l_mal");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("a refresh that was waiting behind a sign-out does not spend the cookie afterwards", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    const { facade } = make(server);
    await settle();
    server.state.latencyMs = 100;
    const out = facade.signOut();
    const token = facade.getIdToken(true); // queued behind the sign-out
    await vi.advanceTimersByTimeAsync(1_000);
    await out;
    expect(await token).toBeNull();
    expect(server.state.refreshCalls).toBe(1); // only the page-load restore
  });

  it("signing out when already signed out is harmless", async () => {
    const { facade } = make(fakeServer(null));
    await settle();
    await expect(facade.signOut()).resolves.toBeUndefined();
  });
});

describe("two tabs, one cookie", () => {
  function twoTabs(server: ReturnType<typeof fakeServer>) {
    const locks = sharedLocks();
    const bus = sharedBus();
    const a = make(server, createCrossTab({ locks, createChannel: bus.create }));
    const b = make(server, createCrossTab({ locks, createChannel: bus.create }));
    return { a: a.facade, b: b.facade, bus };
  }

  it("both tabs restoring at once take turns: two refreshes, never overlapping", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    server.state.latencyMs = 100;
    const { a, b } = twoTabs(server);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(server.state.refreshCalls).toBe(2);
    expect(server.state.overlappingRefreshes).toBe(0);
    expect(a.currentUser?.uid).toBe("l_mal");
    expect(b.currentUser?.uid).toBe("l_mal");
    // Each tab holds its OWN access token.
    expect(await a.getIdToken()).not.toBe(await b.getIdToken());
  });

  it("both tabs refreshing an expiring token at the same moment never overlap, and both stay signed in", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    const { a, b } = twoTabs(server);
    await settle();
    server.state.latencyMs = 100;
    await vi.advanceTimersByTimeAsync(58 * 60_000);

    const tokens = Promise.all([a.getIdToken(), b.getIdToken(), a.getIdToken(), b.getIdToken()]);
    await vi.advanceTimersByTimeAsync(1_000);
    const [a1, b1, a2, b2] = await tokens;
    expect(a1).toBe(a2);
    expect(b1).toBe(b2);
    expect(server.state.refreshCalls).toBe(4); // two restores + one each
    expect(server.state.overlappingRefreshes).toBe(0);
    expect(a.currentUser?.uid).toBe("l_mal");
    expect(b.currentUser?.uid).toBe("l_mal");
  });

  it("signing out in one tab signs the other out without a call", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    const { a, b } = twoTabs(server);
    const heardB = vi.fn();
    b.onChange(heardB);
    await settle();
    const callsBefore = server.state.refreshCalls;

    await a.signOut();
    await settle();
    expect(b.currentUser).toBeNull();
    expect(heardB.mock.calls.map((c) => c[0]?.uid ?? null)).toEqual(["l_mal", null]);
    expect(await b.getIdToken()).toBeNull();
    expect(server.state.refreshCalls).toBe(callsBefore);
  });

  it("a tab waiting to refresh when another tab signs out re-checks after the lock and does not spend the cookie", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    const { a, b } = twoTabs(server);
    await settle();
    const callsBefore = server.state.refreshCalls;
    server.state.latencyMs = 100;

    const out = a.signOut(); // holds the lock for 100 ms
    const token = b.getIdToken(true); // waits for it
    await vi.advanceTimersByTimeAsync(1_000);
    await out;
    expect(await token).toBeNull();
    expect(server.state.refreshCalls).toBe(callsBefore);
  });

  it("signing in in one tab signs a signed-out tab in, with its own token", async () => {
    const server = fakeServer(null);
    const { a, b } = twoTabs(server);
    const heardB = vi.fn();
    b.onChange(heardB);
    await settle();
    expect(heardB.mock.calls).toEqual([[null]]);

    await a.signInWithPassword("reynolds", "serenity-valley");
    await settle();
    expect(b.currentUser?.uid).toBe("l_mal");
    expect(heardB).toHaveBeenCalledTimes(2);
    expect(await b.getIdToken()).not.toBe(await a.getIdToken());
    expect(server.state.overlappingRefreshes).toBe(0);
  });

  it("another account signing in elsewhere replaces this tab's user", async () => {
    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    server.state.accounts.set("zoe", { uid: "l_zoe", password: "browncoat-forever" });
    const { a, b } = twoTabs(server);
    const heardB = vi.fn();
    b.onChange(heardB);
    await settle();
    await a.signInWithPassword("zoe", "browncoat-forever");
    await settle();
    expect(b.currentUser?.uid).toBe("l_zoe");
    expect(heardB.mock.calls.map((c) => c[0]?.uid ?? null)).toEqual(["l_mal", "l_zoe"]);
  });

  it("what tabs tell each other is an event, an account id and a time — never a token", async () => {
    const server = fakeServer(null);
    const { a, bus } = twoTabs(server);
    await settle();
    await a.signInWithPassword("reynolds", "serenity-valley");
    await a.getIdToken(true);
    await a.signOut();
    expect(bus.posted.length).toBe(2);
    const wire = JSON.stringify(bus.posted);
    expect(wire).not.toMatch(/access-\d/);
    for (const message of bus.posted) expect(Object.keys(message as object).sort()).toEqual(["at", "type", "uid"]);
  });
});

describe("nothing secret is ever stored", () => {
  it("a whole session — restore, sign-in, refreshes, sign-out — writes no token to any storage", async () => {
    const written: string[] = [];
    const makeStorage = () => {
      const data = new Map<string, string>();
      return {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => {
          written.push(`${key}=${value}`);
          data.set(key, value);
        },
        removeItem: (key: string) => {
          data.delete(key);
        },
        clear: () => data.clear(),
        key: () => null,
        length: 0,
      };
    };
    // The page's real storages, spied — the facade must not reach for them…
    vi.stubGlobal("localStorage", makeStorage());
    vi.stubGlobal("sessionStorage", makeStorage());
    const cookieWrites: string[] = [];
    vi.stubGlobal("document", {
      get cookie() {
        return "";
      },
      set cookie(value: string) {
        cookieWrites.push(value);
      },
    });
    // …and the one storage it is GIVEN (the lease fallback, as on a plain
    // http LAN address) may only ever hold lease and event metadata.
    const leaseStorage = makeStorage();

    const server = fakeServer({ uid: "l_mal", loginName: "reynolds" });
    const { facade } = make(server, createCrossTab({ storage: leaseStorage }));
    await vi.advanceTimersByTimeAsync(1_000);
    const seen = new Set<string>();
    seen.add((await facade.getIdToken())!);
    const forced = facade.getIdToken(true);
    await vi.advanceTimersByTimeAsync(1_000);
    seen.add((await forced)!);
    const out = facade.signOut();
    await vi.advanceTimersByTimeAsync(1_000);
    await out;
    const signIn = facade.signInWithPassword("reynolds", "serenity-valley");
    await vi.advanceTimersByTimeAsync(1_000);
    await signIn;
    seen.add((await facade.getIdToken())!);
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    const later = facade.getIdToken();
    await vi.advanceTimersByTimeAsync(1_000);
    seen.add((await later)!);

    expect(seen.size).toBe(4);
    expect(written.length).toBeGreaterThan(0); // the lease WAS used — the spy is live
    for (const entry of written) {
      for (const token of seen) expect(entry).not.toContain(token);
      expect(entry).not.toContain("serenity-valley");
      expect(entry).toMatch(/^bbs\.auth\.(lease|event)=/);
    }
    expect(cookieWrites).toEqual([]);
    vi.unstubAllGlobals();
  });
});
