/**
 * The account calls added for the web client's account screens, at the two
 * layers they live in:
 *
 *   localAuthApi.ts  the wire — `auth.changePassword` (the one call with a
 *                    bearer), `auth.redeemResetCode`, and the invite code on
 *                    `auth.signUp`;
 *   localAuth.ts     the facade — `changePassword` adopts the server's new
 *                    session under the cookie lock and stays signed in;
 *                    `redeemResetCode` signs nobody in; the invite code is
 *                    passed through; `onSessionEnded` fires only when the
 *                    SERVER ended a session the page was holding.
 *
 * (The invite-code tests replace `signUpInvite.test.ts`: the code used to be
 * slipped into the request by a `fetch` wrapper; it is now a field.)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCrossTab, type BroadcastChannelLike, type CrossTab, type LockManagerLike } from "../crossTab";
import { createLocalAuth } from "../localAuth";
import { LocalAuthError, createLocalAuthApi, type FetchLike, type LocalAuthApi, type LocalSessionResult } from "../localAuthApi";
import type { AuthUser } from "../types";

// ---------------------------------------------------------------------------
// the wire

const SESSION = {
  uid: "l_abc",
  loginName: "reynolds",
  accessToken: "access-new",
  accessTokenExpiresAt: "2026-11-13T13:00:00.000Z",
  refreshToken: null,
  refreshTokenExpiresAt: "2027-01-12T12:00:00.000Z",
};

function answer(status: number, body: unknown, headers: Record<string, string> = {}) {
  return {
    status,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}
const trpcError = (code: string, message: string, httpStatus: number) =>
  answer(httpStatus, { error: { message, code: -32000, data: { code, httpStatus } } });

function wire(respond: () => ReturnType<typeof answer>) {
  const requests: { url: string; method: string; headers: Record<string, string>; body: unknown; credentials: string }[] = [];
  const fetch: FetchLike = async (url, init) => {
    requests.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined, credentials: init.credentials });
    return respond();
  };
  const api = createLocalAuthApi({ baseUrl: () => "http://bbs.lan", fetch, now: () => Date.parse("2026-11-13T12:00:00.000Z") });
  return { api, requests };
}

describe("the wire: auth.signUp and the invite code", () => {
  it("without a code the request is exactly what it always was — two fields, no `inviteCode` key", async () => {
    const { api, requests } = wire(() => answer(200, { result: { data: SESSION } }));
    await api.signUp({ loginName: "reynolds", password: "serenity-valley" });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("http://bbs.lan/trpc/auth.signUp");
    expect(requests[0]!.body).toEqual({ loginName: "reynolds", password: "serenity-valley" });
    expect(Object.keys(requests[0]!.body as object)).toEqual(["loginName", "password"]);
  });

  it("with a code it is a third field of the same one request", async () => {
    const { api, requests } = wire(() => answer(200, { result: { data: SESSION } }));
    await api.signUp({ loginName: "reynolds", password: "serenity-valley", inviteCode: "firefly-class" });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.body).toEqual({ loginName: "reynolds", password: "serenity-valley", inviteCode: "firefly-class" });
    expect(requests[0]!.credentials).toBe("same-origin");
    expect(Object.keys(requests[0]!.headers).map((h) => h.toLowerCase())).not.toContain("authorization");
  });

  it("the code goes on sign-up and on nothing else", async () => {
    const { api, requests } = wire(() => answer(200, { result: { data: SESSION } }));
    await api.signUp({ loginName: "reynolds", password: "serenity-valley", inviteCode: "firefly-class" });
    await api.signIn({ loginName: "reynolds", password: "serenity-valley" });
    await api.refresh();
    expect(requests.slice(1).map((r) => JSON.stringify(r.body))).toEqual(['{"loginName":"reynolds","password":"serenity-valley"}', "{}"]);
  });

  it("a wrong code is the server's FORBIDDEN sentence", async () => {
    const { api } = wire(() => trpcError("FORBIDDEN", "That invite code is not right. Ask the sysop for the current one.", 403));
    await expect(api.signUp({ loginName: "reynolds", password: "serenity-valley", inviteCode: "nope" })).rejects.toMatchObject({
      kind: "forbidden",
      message: "That invite code is not right. Ask the sysop for the current one.",
    });
  });
});

describe("the wire: auth.changePassword", () => {
  it("is one POST with the caller's access token as the bearer, the two passwords, and same-origin credentials", async () => {
    const { api, requests } = wire(() => answer(200, { result: { data: SESSION } }));
    const result = await api.changePassword!({ currentPassword: "old-password-1", newPassword: "new-password-2" }, "access-old");
    expect(requests).toEqual([
      {
        url: "http://bbs.lan/trpc/auth.changePassword",
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer access-old" },
        body: { currentPassword: "old-password-1", newPassword: "new-password-2" },
        credentials: "same-origin",
      },
    ]);
    // A NEW session, read exactly as a sign-in's is.
    expect(result.session.accessToken).toBe("access-new");
    expect(result.accessTokenTtlMs).toBe(60 * 60 * 1000);
  });

  it("it is the ONLY call that carries a bearer", async () => {
    const { api, requests } = wire(() => answer(200, { result: { data: SESSION } }));
    await api.signIn({ loginName: "a", password: "b" });
    await api.signUp({ loginName: "a", password: "b" });
    await api.refresh();
    await api.signOut();
    await api.redeemResetCode!({ loginName: "a", code: "c", newPassword: "d" });
    for (const request of requests) expect(Object.keys(request.headers).map((h) => h.toLowerCase())).not.toContain("authorization");
  });

  it("a wrong current password is FORBIDDEN with the server's sentence; one request, no retry", async () => {
    const { api, requests } = wire(() => trpcError("FORBIDDEN", "That is not your current password.", 403));
    await expect(api.changePassword!({ currentPassword: "x", newPassword: "new-password-2" }, "t")).rejects.toMatchObject({
      kind: "forbidden",
      message: "That is not your current password.",
    });
    expect(requests).toHaveLength(1);
  });
});

describe("the wire: auth.redeemResetCode", () => {
  it("sends the login name, the code AS TYPED and the new password; no bearer", async () => {
    const { api, requests } = wire(() => answer(200, { result: { data: { passwordChanged: true } } }));
    await expect(api.redeemResetCode!({ loginName: "reynolds", code: " k7qf 2mxd 9htr 4wpa ", newPassword: "new-password-2" })).resolves.toBeUndefined();
    expect(requests).toEqual([
      {
        url: "http://bbs.lan/trpc/auth.redeemResetCode",
        method: "POST",
        headers: { "content-type": "application/json" },
        body: { loginName: "reynolds", code: " k7qf 2mxd 9htr 4wpa ", newPassword: "new-password-2" },
        credentials: "same-origin",
      },
    ]);
  });

  it("every failed code is one UNAUTHORIZED; the limiter's 429 and the busy answer are told apart by `code`", async () => {
    const failed = wire(() => trpcError("UNAUTHORIZED", "That reset code does not work for this login name. Ask the sysop for a new one.", 401));
    await expect(failed.api.redeemResetCode!({ loginName: "a", code: "b", newPassword: "c" })).rejects.toMatchObject({ kind: "unauthorized" });
    expect(failed.requests).toHaveLength(1);

    const limited = wire(() => answer(429, { statusCode: 429, error: "Too Many Requests", message: "Rate limit exceeded" }, { "retry-after": "42" }));
    await expect(limited.api.redeemResetCode!({ loginName: "a", code: "b", newPassword: "c" })).rejects.toMatchObject({ kind: "rateLimited", code: null });

    const busy = wire(() => trpcError("TOO_MANY_REQUESTS", "The server is busy signing people in. Try again in a moment.", 429));
    await expect(busy.api.redeemResetCode!({ loginName: "a", code: "b", newPassword: "c" })).rejects.toMatchObject({
      kind: "rateLimited",
      code: "TOO_MANY_REQUESTS",
      message: "The server is busy signing people in. Try again in a moment.",
    });
  });
});

// ---------------------------------------------------------------------------
// the facade, against a fake server with one cookie jar

const HOUR = 60 * 60 * 1000;
const unauthorized = (message = "Your session has ended. Please sign in again.") => new LocalAuthError("unauthorized", message, "UNAUTHORIZED");

function fakeServer() {
  const state = {
    /** Whose session the browser's cookie opens (null = no cookie). */
    cookie: null as null | { uid: string; loginName: string; generation: number },
    /** Bumped when every session of the account is ended. */
    generation: 1,
    /** Access tokens the server still accepts. */
    live: new Set<string>(),
    minted: 0,
    password: "serenity-valley",
    disabled: false,
    refreshCalls: 0,
    changeCalls: [] as { currentPassword: string; newPassword: string; accessToken: string }[],
    redeemCalls: [] as { loginName: string; code: string; newPassword: string }[],
    signUpInputs: [] as unknown[],
    inFlight: 0,
    overlapping: 0,
    code: "K7QF-2MXD-9HTR-4WPA" as string | null,
    latencyMs: 0,
  };
  const wait = () => (state.latencyMs > 0 ? new Promise((r) => setTimeout(r, state.latencyMs)) : Promise.resolve());
  const mint = (): LocalSessionResult => {
    const accessToken = `access-${++state.minted}`;
    state.live.add(accessToken);
    return {
      session: {
        uid: "l_mal",
        loginName: "reynolds",
        accessToken,
        accessTokenExpiresAt: new Date(Date.now() + HOUR).toISOString(),
        refreshToken: null,
        refreshTokenExpiresAt: new Date(Date.now() + 60 * 24 * HOUR).toISOString(),
      },
      accessTokenTtlMs: HOUR,
    };
  };
  /** Every cookie-touching call must run alone. */
  const exclusive = async <T,>(work: () => Promise<T>): Promise<T> => {
    state.inFlight += 1;
    if (state.inFlight > 1) state.overlapping += 1;
    try {
      await wait();
      return await work();
    } finally {
      state.inFlight -= 1;
    }
  };
  const endEverySession = () => {
    state.generation += 1;
    state.live.clear();
  };

  const api: LocalAuthApi = {
    methods: async () => ({ mode: "local" as const, local: null }),
    signUp: (input) =>
      exclusive(async () => {
        state.signUpInputs.push(input);
        state.cookie = { uid: "l_mal", loginName: "reynolds", generation: state.generation };
        return mint();
      }),
    signIn: ({ password }) =>
      exclusive(async () => {
        if (state.disabled) throw new LocalAuthError("forbidden", "This account has been disabled.", "FORBIDDEN");
        if (password !== state.password) throw unauthorized("Wrong login name or password.");
        state.cookie = { uid: "l_mal", loginName: "reynolds", generation: state.generation };
        return mint();
      }),
    refresh: () =>
      exclusive(async () => {
        state.refreshCalls += 1;
        if (!state.cookie || state.cookie.generation !== state.generation) {
          state.cookie = null;
          throw unauthorized();
        }
        return mint();
      }),
    signOut: () =>
      exclusive(async () => {
        state.cookie = null;
      }),
    changePassword: (input, accessToken) =>
      exclusive(async () => {
        state.changeCalls.push({ ...input, accessToken });
        if (!state.live.has(accessToken)) throw unauthorized("UNAUTHORIZED");
        if (input.currentPassword !== state.password) throw new LocalAuthError("forbidden", "That is not your current password.", "FORBIDDEN");
        state.password = input.newPassword;
        endEverySession();
        state.cookie = { uid: "l_mal", loginName: "reynolds", generation: state.generation };
        return mint();
      }),
    redeemResetCode: (input) =>
      exclusive(async () => {
        state.redeemCalls.push(input);
        if (input.loginName !== "reynolds" || input.code !== state.code) {
          throw unauthorized("That reset code does not work for this login name. Ask the sysop for a new one.");
        }
        state.code = null;
        state.password = input.newPassword;
        endEverySession();
        state.cookie = null; // the server drops this browser's cookie
      }),
  };
  return { api, state, endEverySession };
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

function tab(server: ReturnType<typeof fakeServer>, crossTab: CrossTab = soloTab()) {
  const ended: LocalAuthError[] = [];
  const facade = createLocalAuth({ api: server.api, crossTab, onWarning: () => {}, onSessionEnded: (error) => ended.push(error) });
  const heard: (AuthUser | null)[] = [];
  facade.onChange((user) => heard.push(user));
  return { facade, heard, ended };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-13T12:00:00.000Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("what the local facade says it can do", () => {
  it("changePassword and resetCode are on, and the methods exist", () => {
    const { facade } = tab(fakeServer());
    expect(facade.capabilities.changePassword).toBe(true);
    expect(facade.capabilities.resetCode).toBe(true);
    expect(typeof facade.changePassword).toBe("function");
    expect(typeof facade.redeemResetCode).toBe("function");
  });

  it("an API without the two calls (an older fake, another client) makes them reject, not crash", async () => {
    const server = fakeServer();
    const { changePassword: _c, redeemResetCode: _r, ...older } = server.api;
    const facade = createLocalAuth({ api: older, crossTab: soloTab(), onWarning: () => {} });
    await settle();
    await expect(facade.redeemResetCode!({ identifier: "reynolds", code: "x", newPassword: "y" })).rejects.toThrow(/not available/);
    await expect(facade.changePassword!({ currentPassword: "a", newPassword: "b" })).rejects.toThrow(/not available/);
  });
});

describe("sign-up with an invite code", () => {
  it("passes the code to auth.signUp, in the one request, under the cookie lock", async () => {
    const server = fakeServer();
    const { facade, heard } = tab(server);
    await settle();
    await facade.signUpWithPassword({ identifier: "reynolds", password: "serenity-valley", displayName: "Mal", inviteCode: "firefly-class" });
    expect(server.state.signUpInputs).toEqual([{ loginName: "reynolds", password: "serenity-valley", inviteCode: "firefly-class" }]);
    expect(server.state.overlapping).toBe(0);
    expect(heard.at(-1)?.displayName).toBe("Mal");
  });

  it("without one, the call carries no `inviteCode` key at all", async () => {
    const server = fakeServer();
    const { facade } = tab(server);
    await settle();
    await facade.signUpWithPassword({ identifier: "reynolds", password: "serenity-valley" });
    expect(server.state.signUpInputs).toEqual([{ loginName: "reynolds", password: "serenity-valley" }]);
    expect(Object.keys(server.state.signUpInputs[0] as object)).toEqual(["loginName", "password"]);
  });

  it("two tabs signing up at the same moment still take turns", async () => {
    const server = fakeServer();
    server.state.latencyMs = 20;
    const locks = sharedLocks();
    const bus = sharedBus();
    const a = tab(server, createCrossTab({ locks, createChannel: bus.create }));
    const b = tab(server, createCrossTab({ locks, createChannel: bus.create }));
    await vi.advanceTimersByTimeAsync(100);
    const both = Promise.all([
      a.facade.signUpWithPassword({ identifier: "reynolds", password: "serenity-valley", inviteCode: "one" }),
      b.facade.signUpWithPassword({ identifier: "reynolds", password: "serenity-valley", inviteCode: "two" }),
    ]);
    await vi.advanceTimersByTimeAsync(500);
    await both;
    expect(server.state.overlapping).toBe(0);
  });
});

describe("changePassword", () => {
  async function signedIn(server = fakeServer(), crossTab: CrossTab = soloTab()) {
    const t = tab(server, crossTab);
    await settle();
    await t.facade.signInWithPassword("reynolds", "serenity-valley");
    await settle();
    return { server, ...t };
  }

  it("sends the current access token, adopts the NEW session, and stays signed in — no onChange, no refresh spent", async () => {
    const { server, facade, heard, ended } = await signedIn();
    const before = await facade.getIdToken();
    const user = facade.currentUser;
    const callbacks = heard.length;
    const refreshes = server.state.refreshCalls;

    await facade.changePassword!({ currentPassword: "serenity-valley", newPassword: "a-new-password-22" });

    expect(server.state.changeCalls).toEqual([{ currentPassword: "serenity-valley", newPassword: "a-new-password-22", accessToken: before }]);
    const after = await facade.getIdToken();
    expect(after).not.toBe(before);
    expect(server.state.live.has(after!)).toBe(true); // the token in hand is one the server accepts
    expect(server.state.live.has(before!)).toBe(false); // …and the old one is dead
    expect(facade.currentUser).toBe(user); // the same account, the same object
    expect(heard).toHaveLength(callbacks);
    expect(server.state.refreshCalls).toBe(refreshes);
    expect(ended).toEqual([]);
  });

  it("runs under the cookie lock: it never overlaps a refresh in this tab or another", async () => {
    const server = fakeServer();
    const locks = sharedLocks();
    const bus = sharedBus();
    const a = await signedIn(server, createCrossTab({ locks, createChannel: bus.create }));
    const b = tab(server, createCrossTab({ locks, createChannel: bus.create }));
    await settle();
    server.state.latencyMs = 30;
    const all = Promise.all([
      a.facade.changePassword!({ currentPassword: "serenity-valley", newPassword: "a-new-password-22" }),
      b.facade.getIdToken(true),
      a.facade.getIdToken(true),
    ]);
    await vi.advanceTimersByTimeAsync(1_000);
    await all;
    expect(server.state.overlapping).toBe(0);
    expect(a.facade.currentUser?.uid).toBe("l_mal");
    expect(b.facade.currentUser?.uid).toBe("l_mal");
  });

  it("another tab of the SAME browser shares the new cookie: its next refresh works and it stays signed in", async () => {
    const server = fakeServer();
    const locks = sharedLocks();
    const bus = sharedBus();
    const a = await signedIn(server, createCrossTab({ locks, createChannel: bus.create }));
    const b = tab(server, createCrossTab({ locks, createChannel: bus.create }));
    await settle();
    const stale = await b.facade.getIdToken();
    await a.facade.changePassword!({ currentPassword: "serenity-valley", newPassword: "a-new-password-22" });
    await settle();
    expect(server.state.live.has(stale!)).toBe(false);
    // What the API transport does when the stale token is refused (refusedCalls.ts).
    const renewed = await b.facade.getIdToken(true);
    expect(server.state.live.has(renewed!)).toBe(true);
    expect(b.facade.currentUser?.uid).toBe("l_mal");
    expect(b.ended).toEqual([]);
  });

  it("another BROWSER (its own cookie) is signed out at its next refresh, and is told the server ended it", async () => {
    const server = fakeServer();
    const here = await signedIn(server);
    // A second device: same account, its own cookie jar — modelled as the
    // cookie it would present having been ended with every other session.
    const elsewhereServer = { ...server, api: { ...server.api, refresh: async () => { server.state.refreshCalls += 1; throw unauthorized(); } } };
    const there = tab(elsewhereServer as ReturnType<typeof fakeServer>);
    await settle();
    // (it restored signed out in this model; sign it in to hold a session)
    await there.facade.signInWithPassword("reynolds", "serenity-valley");
    await settle();
    await here.facade.changePassword!({ currentPassword: "serenity-valley", newPassword: "a-new-password-22" });
    expect(await there.facade.getIdToken(true)).toBeNull();
    expect(there.facade.currentUser).toBeNull();
    expect(there.heard.at(-1)).toBeNull();
    expect(there.ended.map((error) => error.kind)).toEqual(["unauthorized"]);
  });

  it("a wrong current password: the server's sentence, ONE request, still signed in with the same token", async () => {
    const { server, facade, heard } = await signedIn();
    const before = await facade.getIdToken();
    const callbacks = heard.length;
    await expect(facade.changePassword!({ currentPassword: "not-it", newPassword: "a-new-password-22" })).rejects.toMatchObject({
      kind: "forbidden",
      message: "That is not your current password.",
    });
    expect(server.state.changeCalls).toHaveLength(1);
    expect(await facade.getIdToken()).toBe(before);
    expect(heard).toHaveLength(callbacks);
    expect(server.state.password).toBe("serenity-valley");
  });

  it("an access token that was cut meanwhile: ONE refresh, one more try, and it goes through", async () => {
    const { server, facade } = await signedIn();
    const stale = await facade.getIdToken();
    server.state.live.delete(stale!); // cut, but the cookie still opens the session
    await facade.changePassword!({ currentPassword: "serenity-valley", newPassword: "a-new-password-22" });
    expect(server.state.changeCalls.map((c) => c.accessToken)).toEqual([stale, expect.not.stringMatching(stale!)]);
    expect(server.state.refreshCalls).toBe(2); // the page load's, and this one
    expect(server.state.password).toBe("a-new-password-22");
  });

  it("…and when that refresh is refused the page is signed out and the call is not sent again", async () => {
    const { server, facade, heard, ended } = await signedIn();
    server.endEverySession();
    await expect(facade.changePassword!({ currentPassword: "serenity-valley", newPassword: "a-new-password-22" })).rejects.toMatchObject({ kind: "unauthorized" });
    expect(server.state.changeCalls).toHaveLength(1);
    expect(facade.currentUser).toBeNull();
    expect(heard.at(-1)).toBeNull();
    expect(ended).toHaveLength(1);
    expect(server.state.password).toBe("serenity-valley");
  });

  it("nobody signed in: rejects without a request", async () => {
    const server = fakeServer();
    const { facade } = tab(server);
    await settle();
    await expect(facade.changePassword!({ currentPassword: "a", newPassword: "b" })).rejects.toThrow(/nobody is signed in/);
    expect(server.state.changeCalls).toEqual([]);
  });
});

describe("redeemResetCode", () => {
  it("sets the password and does NOT sign in: no user, no token, no session callback", async () => {
    const server = fakeServer();
    const { facade, heard } = tab(server);
    await settle();
    const callbacks = heard.length;
    await facade.redeemResetCode!({ identifier: "reynolds", code: "K7QF-2MXD-9HTR-4WPA", newPassword: "a-new-password-22" });
    expect(server.state.redeemCalls).toEqual([{ loginName: "reynolds", code: "K7QF-2MXD-9HTR-4WPA", newPassword: "a-new-password-22" }]);
    expect(facade.currentUser).toBeNull();
    expect(await facade.getIdToken()).toBeNull();
    expect(heard).toHaveLength(callbacks);
    // The player signs in next, with the new password — a separate call.
    await facade.signInWithPassword("reynolds", "a-new-password-22");
    expect(facade.currentUser?.loginName).toBe("reynolds");
  });

  it("passes the code on exactly as typed — the server does the forgiving", async () => {
    const server = fakeServer();
    server.state.code = " k7qf 2mxd-9htr 4wpa";
    const { facade } = tab(server);
    await settle();
    await facade.redeemResetCode!({ identifier: "reynolds", code: " k7qf 2mxd-9htr 4wpa", newPassword: "a-new-password-22" });
    expect(server.state.redeemCalls[0]!.code).toBe(" k7qf 2mxd-9htr 4wpa");
  });

  it("a code that does not work: the server's one answer reaches the caller, one request, nothing changes", async () => {
    const server = fakeServer();
    const { facade } = tab(server);
    await settle();
    await expect(facade.redeemResetCode!({ identifier: "reynolds", code: "0000-0000-0000-0000", newPassword: "a-new-password-22" })).rejects.toMatchObject({ kind: "unauthorized" });
    expect(server.state.redeemCalls).toHaveLength(1);
    expect(server.state.password).toBe("serenity-valley");
  });

  it("takes the cookie lock, and tabs of this browser that were signed in follow the cookie out", async () => {
    const server = fakeServer();
    const locks = sharedLocks();
    const bus = sharedBus();
    const signedInTab = tab(server, createCrossTab({ locks, createChannel: bus.create }));
    await settle();
    await signedInTab.facade.signInWithPassword("reynolds", "serenity-valley");
    const resetTab = tab(server, createCrossTab({ locks, createChannel: bus.create }));
    await settle();
    // The reset tab followed the sign-in; the player signs it out of the form's way is not needed —
    // redeeming drops the browser's cookie whoever held it.
    server.state.latencyMs = 20;
    const refreshes = server.state.refreshCalls;
    const both = Promise.all([
      resetTab.facade.redeemResetCode!({ identifier: "reynolds", code: "K7QF-2MXD-9HTR-4WPA", newPassword: "a-new-password-22" }),
      signedInTab.facade.getIdToken(true).catch(() => null),
    ]);
    await vi.advanceTimersByTimeAsync(500);
    await both;
    await settle();
    expect(server.state.overlapping).toBe(0);
    expect(resetTab.facade.currentUser).toBeNull();
    expect(signedInTab.facade.currentUser).toBeNull();
    expect(server.state.refreshCalls).toBeLessThanOrEqual(refreshes + 1);
  });
});

describe("onSessionEnded", () => {
  it("fires when a refresh is refused while a session was in hand — once, before listeners hear null, with the server's refusal", async () => {
    const server = fakeServer();
    const order: string[] = [];
    const facade = createLocalAuth({ api: server.api, crossTab: soloTab(), onWarning: () => {}, onSessionEnded: (error) => order.push(`ended:${error.kind}`) });
    facade.onChange((user) => order.push(user ? "in" : "out"));
    await settle();
    await facade.signInWithPassword("reynolds", "serenity-valley");
    await settle();
    server.endEverySession();
    expect(await facade.getIdToken(true)).toBeNull();
    expect(order).toEqual(["out", "in", "ended:unauthorized", "out"]);
    // Signed out now: asking again costs nothing and says nothing.
    expect(await facade.getIdToken(true)).toBeNull();
    expect(order).toHaveLength(4);
  });

  it("does NOT fire for a page load that finds no session, for the player's own sign-out, or for a sign-out followed from another tab", async () => {
    const server = fakeServer();
    const locks = sharedLocks();
    const bus = sharedBus();
    const a = tab(server, createCrossTab({ locks, createChannel: bus.create }));
    const b = tab(server, createCrossTab({ locks, createChannel: bus.create }));
    await settle(); // both restored: no cookie
    await a.facade.signInWithPassword("reynolds", "serenity-valley");
    await settle();
    expect(b.facade.currentUser?.uid).toBe("l_mal");
    await a.facade.signOut();
    await settle();
    expect(a.facade.currentUser).toBeNull();
    expect(b.facade.currentUser).toBeNull();
    expect(a.ended).toEqual([]);
    expect(b.ended).toEqual([]);
  });

  it("does not fire when the server could not be asked (offline is not signed out)", async () => {
    const server = fakeServer();
    const { facade, ended } = tab(server);
    await settle();
    await facade.signInWithPassword("reynolds", "serenity-valley");
    server.api.refresh = async () => {
      throw new LocalAuthError("network", "Could not reach the server.");
    };
    await expect(facade.getIdToken(true)).rejects.toMatchObject({ kind: "network" });
    expect(facade.currentUser?.uid).toBe("l_mal");
    expect(ended).toEqual([]);
  });

  it("a hook that throws does not stop the sign-out", async () => {
    const server = fakeServer();
    const facade = createLocalAuth({ api: server.api, crossTab: soloTab(), onWarning: () => {}, onSessionEnded: () => { throw new Error("boom"); } });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await settle();
    await facade.signInWithPassword("reynolds", "serenity-valley");
    server.endEverySession();
    expect(await facade.getIdToken(true)).toBeNull();
    expect(facade.currentUser).toBeNull();
    spy.mockRestore();
  });
});
