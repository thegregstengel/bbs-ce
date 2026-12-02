/**
 * The refused-call link (services/refusedCalls.ts) on its own: a fake "next
 * link" that answers the way the server does, a fake facade that counts
 * refreshes, a fake clock.
 *
 * What is held here: many refusals → ONE refresh; each call resent ONCE;
 * signed out when the refresh is refused; `auth.*` never touched; the live
 * stream reconnected once and restarted once; nothing loops.
 */
import { describe, expect, it, vi } from "vitest";
import {
  REAUTH_SPACING_MS,
  createRefusedCallLink,
  dropLiveConnection,
  refusalCode,
  type LiveClientLike,
  type RefusedCallOperation,
} from "../refusedCalls";

const refused = (code: string, message = code) => Object.assign(new Error(message), { data: { code } });
const flush = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};

interface Sent {
  op: RefusedCallOperation;
  /** The token the facade had in hand when the call went out. */
  token: string | null;
  observer: { next(v: unknown): void; error(e: unknown): void; complete(): void };
  unsubscribed: boolean;
}

/**
 * A facade with one account. `cut()` is the server refusing the token in
 * hand; `refreshWorks` says whether the cookie still opens a session.
 */
function stage(options: { refreshWorks?: boolean; resetStream?: boolean; sessionKey?: boolean } = {}) {
  const state = {
    token: "token-1" as string | null,
    minted: 1,
    refreshWorks: options.refreshWorks ?? true,
    refreshes: 0,
    refreshFails: null as null | Error,
    time: 1_000_000,
    resets: 0,
    sessionKey: 0,
  };
  const sent: Sent[] = [];
  const getIdToken = vi.fn(async (force?: boolean) => {
    if (!force || state.token === null) return state.token;
    state.refreshes += 1;
    await Promise.resolve();
    if (state.refreshFails) throw state.refreshFails;
    state.token = state.refreshWorks ? `token-${++state.minted}` : null;
    return state.token;
  });
  const link = createRefusedCallLink({
    getIdToken,
    now: () => state.time,
    ...(options.sessionKey ? { sessionKey: () => state.sessionKey } : {}),
    ...(options.resetStream === false
      ? {}
      : {
          resetStream: async () => {
            state.resets += 1;
            await Promise.resolve();
          },
        }),
  })();
  const next = (op: RefusedCallOperation) => ({
    subscribe(observer: Sent["observer"]) {
      const entry: Sent = { op, token: state.token, observer, unsubscribed: false };
      sent.push(entry);
      return {
        unsubscribe() {
          entry.unsubscribed = true;
        },
      };
    },
  });
  /** Make a call through the link; returns what its caller saw. */
  function call(path: string, type = "query") {
    const seen = { values: [] as unknown[], error: null as unknown, completed: false };
    const subscription = link({ op: { type, path }, next }).subscribe({
      next: (value) => seen.values.push(value),
      error: (error) => (seen.error = error),
      complete: () => (seen.completed = true),
    });
    return { seen, subscription };
  }
  return { state, sent, call, getIdToken };
}

describe("refusalCode", () => {
  it("reads the tRPC code off a client error, and nothing off anything else", () => {
    expect(refusalCode(refused("UNAUTHORIZED"))).toBe("UNAUTHORIZED");
    expect(refusalCode(new Error("network"))).toBeNull();
    expect(refusalCode({ data: null })).toBeNull();
    expect(refusalCode({ data: { code: 401 } })).toBeNull();
    expect(refusalCode(null)).toBeNull();
    expect(refusalCode("UNAUTHORIZED")).toBeNull();
  });
});

describe("an ordinary call", () => {
  it("that succeeds passes straight through: one send, no token asked for", async () => {
    const { sent, call, getIdToken } = stage();
    const { seen } = call("nav.move", "mutation");
    sent[0]!.observer.next({ result: { data: "moved" } });
    sent[0]!.observer.complete();
    expect(seen.values).toEqual([{ result: { data: "moved" } }]);
    expect(seen.completed).toBe(true);
    expect(sent).toHaveLength(1);
    expect(getIdToken).not.toHaveBeenCalled();
  });

  it("refused UNAUTHORIZED → one refresh, resent once with the new token, and the caller only sees the answer", async () => {
    const { state, sent, call } = stage();
    const { seen } = call("nav.move", "mutation");
    sent[0]!.observer.error(refused("UNAUTHORIZED"));
    await flush();
    expect(state.refreshes).toBe(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.token).toBe("token-2");
    expect(seen.error).toBeNull();
    sent[1]!.observer.next({ result: { data: "moved" } });
    sent[1]!.observer.complete();
    expect(seen.values).toEqual([{ result: { data: "moved" } }]);
    expect(seen.completed).toBe(true);
  });

  it("refused again after the resend → the refusal reaches the caller; no second refresh, no third send", async () => {
    const { state, sent, call } = stage();
    const { seen } = call("ship.status");
    sent[0]!.observer.error(refused("UNAUTHORIZED"));
    await flush();
    const second = refused("UNAUTHORIZED", "again");
    sent[1]!.observer.error(second);
    await flush();
    expect(seen.error).toBe(second);
    expect(state.refreshes).toBe(1);
    expect(sent).toHaveLength(2);
  });

  it("any other failure is passed on untouched — FORBIDDEN, NOT_FOUND, a network error", async () => {
    for (const error of [refused("FORBIDDEN"), refused("NOT_FOUND"), refused("TOO_MANY_REQUESTS"), new Error("Failed to fetch")]) {
      const { state, sent, call } = stage();
      const { seen } = call("trade.buy", "mutation");
      sent[0]!.observer.error(error);
      await flush();
      expect(seen.error).toBe(error);
      expect(state.refreshes).toBe(0);
      expect(sent).toHaveLength(1);
    }
  });
});

describe("when the refresh is refused too", () => {
  it("the player is signed out by the facade; the call is NOT resent and its refusal is passed on", async () => {
    const { state, sent, call } = stage({ refreshWorks: false });
    const first = refused("UNAUTHORIZED");
    const { seen } = call("nav.move", "mutation");
    sent[0]!.observer.error(first);
    await flush();
    expect(state.refreshes).toBe(1);
    expect(state.token).toBeNull(); // the facade cleared the session — its listeners put the sign-in screen up
    expect(sent).toHaveLength(1);
    expect(seen.error).toBe(first);
  });

  it("calls made afterwards cost nothing: no refresh, no resend", async () => {
    const { state, sent, call } = stage({ refreshWorks: false });
    call("nav.move", "mutation");
    sent[0]!.observer.error(refused("UNAUTHORIZED"));
    await flush();
    state.time += 60_000;
    for (let i = 0; i < 5; i++) {
      const { seen } = call("player.me");
      sent[sent.length - 1]!.observer.error(refused("UNAUTHORIZED"));
      await flush();
      expect(seen.error).not.toBeNull();
    }
    expect(state.refreshes).toBe(1);
    expect(sent).toHaveLength(6);
  });

  it("a refresh that could not be ASKED (offline) leaves the refusal standing and signs nobody out", async () => {
    const { state, sent, call } = stage();
    state.refreshFails = new Error("Could not reach the server.");
    const first = refused("UNAUTHORIZED");
    const { seen } = call("player.me");
    sent[0]!.observer.error(first);
    await flush();
    expect(seen.error).toBe(first);
    expect(state.token).toBe("token-1");
    expect(sent).toHaveLength(1);
  });
});

describe("no storm", () => {
  it("a batch of N refused calls → ONE refresh, and each call resent once", async () => {
    const { state, sent, call } = stage();
    const callers = Array.from({ length: 12 }, (_, i) => call(`screen.query${i}`));
    for (const entry of sent.slice(0, 12)) entry.observer.error(refused("UNAUTHORIZED"));
    await flush();
    expect(state.refreshes).toBe(1);
    expect(sent).toHaveLength(24);
    expect(sent.slice(12).every((entry) => entry.token === "token-2")).toBe(true);
    expect(new Set(sent.slice(12).map((entry) => entry.op.path)).size).toBe(12);
    expect(callers.every(({ seen }) => seen.error === null)).toBe(true);
  });

  it("a refusal that arrives after the refresh finished, for a call sent before it, does not ask for another", async () => {
    const { state, sent, call } = stage();
    call("a.first");
    call("a.slow"); // sent with token-1, answered late
    sent[0]!.observer.error(refused("UNAUTHORIZED"));
    await flush();
    expect(state.refreshes).toBe(1);
    state.time += 30_000; // well past the spacing
    sent[1]!.observer.error(refused("UNAUTHORIZED"));
    await flush();
    expect(state.refreshes).toBe(1);
    expect(sent[sent.length - 1]!.op.path).toBe("a.slow");
    expect(sent[sent.length - 1]!.token).toBe("token-2");
  });

  it("a call sent after the refresh and STILL refused does not refresh again within the spacing — it is resent once and then fails", async () => {
    const { state, sent, call } = stage();
    call("a.first");
    sent[0]!.observer.error(refused("UNAUTHORIZED"));
    await flush();
    state.time += REAUTH_SPACING_MS - 1;
    const { seen } = call("a.second");
    sent[sent.length - 1]!.observer.error(refused("UNAUTHORIZED"));
    await flush();
    expect(state.refreshes).toBe(1);
    const again = refused("UNAUTHORIZED");
    sent[sent.length - 1]!.observer.error(again);
    await flush();
    expect(seen.error).toBe(again);
    expect(state.refreshes).toBe(1);
  });

  it("…and after the spacing a new refusal may spend one more refresh — never more than one per refusal, never by itself", async () => {
    const { state, sent, call } = stage();
    call("a.first");
    sent[0]!.observer.error(refused("UNAUTHORIZED"));
    await flush();
    state.time += REAUTH_SPACING_MS + 1;
    call("a.later");
    sent[sent.length - 1]!.observer.error(refused("UNAUTHORIZED"));
    await flush();
    expect(state.refreshes).toBe(2);
    // Nothing happens without a call: time alone spends nothing.
    state.time += 10 * 60_000;
    await flush();
    expect(state.refreshes).toBe(2);
  });

  it("a caller that has gone away is not resent to", async () => {
    const { sent, call } = stage();
    const { subscription } = call("nav.scan");
    sent[0]!.observer.error(refused("UNAUTHORIZED"));
    subscription.unsubscribe();
    await flush();
    expect(sent).toHaveLength(1);
  });

  it("unsubscribing after a resend stops the resent call", async () => {
    const { sent, call } = stage();
    const { subscription } = call("nav.scan");
    sent[0]!.observer.error(refused("UNAUTHORIZED"));
    await flush();
    subscription.unsubscribe();
    expect(sent[1]!.unsubscribed).toBe(true);
  });
});

describe("auth.* and setup.* are never touched", () => {
  it("wrong credentials stay a plain error: no refresh, no resend", async () => {
    for (const path of ["auth.signIn", "auth.refresh", "auth.changePassword", "auth.redeemResetCode", "setup.claim"]) {
      const { state, sent, call } = stage();
      const wrong = refused("UNAUTHORIZED", "Wrong login name or password.");
      const { seen } = call(path, "mutation");
      sent[0]!.observer.error(wrong);
      await flush();
      expect(seen.error).toBe(wrong);
      expect(state.refreshes).toBe(0);
      expect(sent).toHaveLength(1);
    }
  });
});

describe("the live stream", () => {
  it("refused UNAUTHORIZED before it started → one refresh, the connection dropped once, the subscription started again once", async () => {
    const { state, sent, call } = stage();
    const { seen } = call("live.events", "subscription");
    sent[0]!.observer.error(refused("UNAUTHORIZED"));
    await flush();
    expect(state.refreshes).toBe(1);
    expect(state.resets).toBe(1);
    expect(sent).toHaveLength(2);
    sent[1]!.observer.next({ result: { type: "started" } });
    sent[1]!.observer.next({ result: { type: "data", data: { id: 1 } } });
    expect(seen.values).toHaveLength(2);
    expect(seen.error).toBeNull();
  });

  it("a running stream ended FORBIDDEN (the server closing an account's streams) → the same, even if a refresh happened while it ran", async () => {
    const { state, sent, call } = stage();
    // A refresh from an ordinary call, long before the stream is ended.
    call("player.me");
    const { seen } = call("live.events", "subscription");
    sent[1]!.observer.next({ result: { type: "started" } });
    sent[0]!.observer.error(refused("UNAUTHORIZED"));
    await flush();
    expect(state.refreshes).toBe(1);
    state.time += 20 * 60_000;
    sent[1]!.observer.error(refused("FORBIDDEN", "This account is no longer permitted to stream live events"));
    await flush();
    expect(state.refreshes).toBe(2);
    expect(state.resets).toBe(1);
    expect(sent[sent.length - 1]!.op.path).toBe("live.events");
    expect(sent[sent.length - 1]!.token).toBe("token-3");
    expect(seen.error).toBeNull();
  });

  it("…and when that refresh is refused: signed out, no reconnect, no restart", async () => {
    const { state, sent, call } = stage({ refreshWorks: false });
    const ended = refused("FORBIDDEN");
    const { seen } = call("live.events", "subscription");
    sent[0]!.observer.next({ result: { type: "started" } });
    sent[0]!.observer.error(ended);
    await flush();
    expect(state.refreshes).toBe(1);
    expect(state.token).toBeNull();
    expect(state.resets).toBe(0);
    expect(sent).toHaveLength(1);
    expect(seen.error).toBe(ended);
  });

  it("FORBIDDEN before it started is a ban, not a dead token: passed on, nothing spent", async () => {
    const { state, sent, call } = stage();
    const banned = refused("FORBIDDEN", "banned");
    const { seen } = call("live.events", "subscription");
    sent[0]!.observer.error(banned);
    await flush();
    expect(seen.error).toBe(banned);
    expect(state.refreshes).toBe(0);
    expect(state.resets).toBe(0);
  });

  it("a banned player's stream does not spin: ended once, restarted once, refused, and every later try is passed on", async () => {
    const { state, sent, call } = stage();
    const first = call("live.events", "subscription");
    sent[0]!.observer.next({ result: { type: "started" } });
    sent[0]!.observer.error(refused("FORBIDDEN"));
    await flush();
    sent[1]!.observer.error(refused("FORBIDDEN", "banned")); // refused at the start this time
    await flush();
    expect(first.seen.error).not.toBeNull();
    // The app's own re-arm (services/live.ts) tries again, every few seconds, for ever.
    for (let i = 0; i < 6; i++) {
      state.time += 60_000;
      const again = call("live.events", "subscription");
      sent[sent.length - 1]!.observer.error(refused("FORBIDDEN", "banned"));
      await flush();
      expect(again.seen.error).not.toBeNull();
    }
    expect(state.refreshes).toBe(1);
    expect(state.resets).toBe(1);
    expect(sent).toHaveLength(8);
  });

  it("a stream the server ends a SECOND time, long after it was restarted, is handled again — not passed on as if spent", async () => {
    // Found in the browser run: a tab whose stream had been restarted after a
    // password change stayed on the game when the console later signed the
    // account out — the second ending was passed on, the app re-subscribed on
    // the same connection, and nothing ever asked for a token.
    const { state, sent, call } = stage();
    const { seen } = call("live.events", "subscription");
    sent[0]!.observer.next({ result: { type: "started" } });
    sent[0]!.observer.error(refused("FORBIDDEN")); // the password was changed elsewhere in this browser
    await flush();
    expect(state.refreshes).toBe(1);
    sent[1]!.observer.next({ result: { type: "started" } });
    state.time += 10 * 60_000;
    state.refreshWorks = false; // now the console signs the account out
    const ended = refused("FORBIDDEN");
    sent[1]!.observer.error(ended);
    await flush();
    expect(state.refreshes).toBe(2);
    expect(state.token).toBeNull(); // signed out by the facade
    expect(seen.error).toBe(ended);
    expect(sent).toHaveLength(2);
  });

  it("…and when that second refresh works, it is restarted again: one more refresh, one more reconnect", async () => {
    const { state, sent, call } = stage();
    const { seen } = call("live.events", "subscription");
    sent[0]!.observer.next({ result: { type: "started" } });
    sent[0]!.observer.error(refused("FORBIDDEN"));
    await flush();
    sent[1]!.observer.next({ result: { type: "started" } });
    state.time += 10 * 60_000;
    sent[1]!.observer.error(refused("FORBIDDEN"));
    await flush();
    expect(state.refreshes).toBe(2);
    expect(state.resets).toBe(2);
    expect(sent).toHaveLength(3);
    expect(seen.error).toBeNull();
  });

  it("a restarted stream that is ended again STRAIGHT AWAY is passed on: no second restart, no second refresh", async () => {
    const { state, sent, call } = stage();
    const { seen } = call("live.events", "subscription");
    sent[0]!.observer.next({ result: { type: "started" } });
    sent[0]!.observer.error(refused("FORBIDDEN"));
    await flush();
    sent[1]!.observer.next({ result: { type: "started" } });
    state.time += REAUTH_SPACING_MS - 1;
    const again = refused("FORBIDDEN");
    sent[1]!.observer.error(again);
    await flush();
    expect(seen.error).toBe(again);
    expect(state.refreshes).toBe(1);
    expect(state.resets).toBe(1);
    expect(sent).toHaveLength(2);
  });

  it("an ordinary call is never resent twice, however long its second answer takes", async () => {
    const { state, sent, call } = stage();
    const { seen } = call("ship.status");
    sent[0]!.observer.error(refused("UNAUTHORIZED"));
    await flush();
    state.time += 10 * 60_000;
    const again = refused("UNAUTHORIZED");
    sent[1]!.observer.error(again);
    await flush();
    expect(seen.error).toBe(again);
    expect(state.refreshes).toBe(1);
    expect(sent).toHaveLength(2);
  });

  it("two streams ended together share one refresh and one reconnect", async () => {
    const { state, sent, call } = stage();
    call("live.events", "subscription");
    call("live.presenceStream", "subscription");
    sent[0]!.observer.next({ result: { type: "started" } });
    sent[1]!.observer.next({ result: { type: "started" } });
    sent[0]!.observer.error(refused("FORBIDDEN"));
    sent[1]!.observer.error(refused("FORBIDDEN"));
    await flush();
    expect(state.refreshes).toBe(1);
    expect(state.resets).toBe(1);
    expect(sent.slice(2).map((entry) => entry.op.path).sort()).toEqual(["live.events", "live.presenceStream"]);
  });

  it("a subscription refused on the OLD connection after the reconnect is restarted without dropping the new one", async () => {
    const { state, sent, call } = stage();
    call("live.events", "subscription");
    call("live.presenceStream", "subscription"); // sent at the same time, refused a moment later
    sent[0]!.observer.error(refused("UNAUTHORIZED"));
    await flush();
    expect(state.resets).toBe(1);
    state.time += 50;
    sent[1]!.observer.error(refused("UNAUTHORIZED"));
    await flush();
    expect(state.refreshes).toBe(1);
    expect(state.resets).toBe(1);
    expect(sent).toHaveLength(4);
  });

  it("without a way to drop the connection the subscription is still restarted once", async () => {
    const { state, sent, call } = stage({ resetStream: false });
    call("live.events", "subscription");
    sent[0]!.observer.error(refused("UNAUTHORIZED"));
    await flush();
    expect(state.refreshes).toBe(1);
    expect(sent).toHaveLength(2);
  });
});

describe("a connection does not outlive the sign-in it was opened under", () => {
  it("the first subscription, and later ones under the same sign-in, start at once on the connection that is there", async () => {
    const { state, sent, call } = stage({ sessionKey: true });
    call("live.events", "subscription");
    call("live.presenceStream", "subscription");
    expect(sent).toHaveLength(2);
    await flush();
    expect(state.resets).toBe(0);
  });

  it("signed out and in again: the next subscription drops the old connection first — once, however many start together", async () => {
    const { state, sent, call } = stage({ sessionKey: true });
    call("live.events", "subscription");
    state.sessionKey += 2; // out, then in
    state.time += 10_000;
    call("live.events", "subscription");
    call("live.presenceStream", "subscription");
    expect(sent).toHaveLength(1); // not started yet: the old connection is being dropped
    await flush();
    expect(state.resets).toBe(1);
    expect(sent.slice(1).map((entry) => entry.op.path).sort()).toEqual(["live.events", "live.presenceStream"]);
    expect(state.refreshes).toBe(0);
    // …and the one after that finds nothing to do.
    call("live.events", "subscription");
    await flush();
    expect(state.resets).toBe(1);
    expect(sent).toHaveLength(4);
  });

  it("a subscription unsubscribed while the old connection was being dropped is never started", async () => {
    const { state, sent, call } = stage({ sessionKey: true });
    call("live.events", "subscription");
    state.sessionKey += 1;
    const { subscription } = call("live.events", "subscription");
    subscription.unsubscribe();
    await flush();
    expect(sent).toHaveLength(1);
  });

  it("ordinary calls never wait and never drop anything", async () => {
    const { state, sent, call } = stage({ sessionKey: true });
    call("live.events", "subscription");
    state.sessionKey += 1;
    call("player.me");
    expect(sent).toHaveLength(2);
    await flush();
    expect(state.resets).toBe(0);
  });
});

describe("dropLiveConnection", () => {
  function fakeClient(options: { reconnects: boolean }) {
    const closeListeners = new Set<() => void>();
    const stateObservers = new Set<{ next(value: { state: string }): void }>();
    let state = "pending";
    const ws = {
      readyState: 1,
      closeCalls: 0,
      close() {
        ws.closeCalls += 1;
        ws.readyState = 2;
      },
      addEventListener: (_type: "close", listener: () => void) => void closeListeners.add(listener),
      removeEventListener: (_type: "close", listener: () => void) => void closeListeners.delete(listener),
    };
    const setState = (next: string) => {
      state = next;
      for (const observer of [...stateObservers]) observer.next({ state });
    };
    const client: LiveClientLike = {
      connection: { ws },
      connectionState: {
        get: () => ({ state }),
        subscribe(observer) {
          stateObservers.add(observer);
          observer.next({ state });
          return { unsubscribe: () => void stateObservers.delete(observer) };
        },
      },
    };
    return {
      client,
      ws,
      /** The browser reports the socket closed; tRPC's listener (first in line) reacts, then ours. */
      fireClose() {
        ws.readyState = 3;
        if (options.reconnects) setState("connecting");
        for (const listener of [...closeListeners]) listener();
      },
      setState,
      listeners: () => closeListeners.size + stateObservers.size,
    };
  }

  it("no connection, or one already closed: nothing to do", async () => {
    await dropLiveConnection({ connection: null, connectionState: { get: () => ({ state: "idle" }), subscribe: () => ({ unsubscribe() {} }) } });
    const { client, ws } = fakeClient({ reconnects: false });
    ws.readyState = 3;
    await dropLiveConnection(client);
    expect(ws.closeCalls).toBe(0);
  });

  it("closes the raw socket and waits for its close event", async () => {
    const { client, ws, fireClose, listeners } = fakeClient({ reconnects: false });
    let done = false;
    const dropped = dropLiveConnection(client).then(() => (done = true));
    await flush();
    expect(ws.closeCalls).toBe(1);
    expect(done).toBe(false);
    fireClose();
    await dropped;
    expect(done).toBe(true);
    expect(listeners()).toBe(0);
  });

  it("when the client reconnects by itself (other subscriptions are open), waits until that connection is up", async () => {
    const { client, fireClose, setState, listeners } = fakeClient({ reconnects: true });
    let done = false;
    const dropped = dropLiveConnection(client).then(() => (done = true));
    await flush();
    fireClose();
    await flush();
    expect(done).toBe(false); // still "connecting"
    setState("pending");
    await dropped;
    expect(done).toBe(true);
    expect(listeners()).toBe(0);
  });

  it("never waits for ever: a close event that does not come is given up on", async () => {
    vi.useFakeTimers();
    try {
      const { client, listeners } = fakeClient({ reconnects: false });
      let done = false;
      void dropLiveConnection(client, 500).then(() => (done = true));
      await vi.advanceTimersByTimeAsync(499);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(done).toBe(true);
      expect(listeners()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
