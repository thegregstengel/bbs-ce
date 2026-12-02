/**
 * What the API transport does when the server refuses a call — LOCAL MODE
 * ONLY (a self-hosted BBS with built-in accounts). `services/trpc.ts` puts
 * this in its link chain when `authFacade.mode === "local"` and not
 * otherwise; the hosted game and the Android app never run a line of it.
 *
 * WHY. A built-in account's access token can be refused before its hour is
 * up: the player changed or reset their password somewhere else, or a sysop
 * disabled the account or signed it out from the console. The server cuts
 * the token at once and answers `UNAUTHORIZED`. Without this, an open tab
 * went on showing the game with every action refused until its next token
 * refresh — up to an hour.
 *
 * WHAT. When an ordinary call is refused:
 *   1. ask the auth facade for a new token — ONE refresh, through the facade,
 *      so its single flight and the cross-tab cookie lock both apply;
 *   2. if a token comes back, send the call again, once;
 *   3. if the refresh is refused too, the facade has already signed the
 *      player out (its listeners put the sign-in screen up); the refusal is
 *      passed on as it came.
 *
 * The live stream gets the same treatment. A WebSocket is authenticated
 * once, when it connects, so a new token means a new connection:
 *   - a subscription refused `UNAUTHORIZED` (the connection was opened with a
 *     token that had been cut), or
 *   - a subscription that was running and is ended `FORBIDDEN` (the server
 *     closes an account's streams when it cuts its tokens)
 * → the same one refresh; then the connection is dropped so the next one
 * presents the new token, and the subscription is started again, once. A
 * subscription refused `FORBIDDEN` before it started is something else (a
 * ban) and is left alone.
 *
 * One more rule for the stream, for the same reason: a connection must not
 * outlive the sign-in it was opened under. The transport keeps an idle
 * socket for half a minute; a player who is signed out and signs in again
 * inside that time would have their new stream ride the old connection —
 * authenticated as whoever opened it. So when the signed-in account has
 * changed since the last subscription started (`sessionKey`), the connection
 * is dropped first.
 *
 * NO LOOP AND NO STORM, by construction:
 *   - a page of calls refused together share one refresh (single flight
 *     here, on top of the facade's own);
 *   - a call sent BEFORE the last refresh finished is resent with the token
 *     in hand — it does not ask for another;
 *   - a call sent AFTER it and still refused does not ask for another within
 *     the next few seconds either: it is resent once with the token in hand
 *     and then fails;
 *   - each call is resent at most once, whatever the second answer is (a
 *     stream that was restarted and has since run for a while may be
 *     restarted again when the server next ends it — never twice in a row);
 *   - once signed out, the facade answers "no token" without a request;
 *   - `auth.*` and `setup.*` are never touched: wrong credentials and a wrong
 *     setup code also answer `UNAUTHORIZED`, and must stay a plain error.
 *
 * A resent mutation cannot apply twice: `UNAUTHORIZED` comes from the check
 * in front of every procedure, so the first send never ran.
 *
 * Nothing here imports the transport, React or Firebase; the pieces it needs
 * are parameters, so it is tested alone (__tests__/refusedCalls.test.ts).
 */

/** A forced refresh this recent is trusted rather than repeated. */
export const REAUTH_SPACING_MS = 5_000;
/** How long to wait for a dropped live connection to finish closing / reopening. */
const STREAM_RESET_TIMEOUT_MS = 3_000;

/** Procedures whose `UNAUTHORIZED` is an answer, not a dead session. */
const EXEMPT_PREFIXES = ["auth.", "setup."];

export interface RefusedCallOptions {
  /** The auth facade's token call. `true` forces a refresh. */
  getIdToken(forceRefresh?: boolean): Promise<string | null>;
  /**
   * Drop the live connection, and resolve once a new one may be used. Left
   * out, subscriptions are restarted on the connection that is there.
   */
  resetStream?: () => Promise<void>;
  /**
   * A value that changes whenever the signed-in account does (in, out, or
   * another account). A subscription that starts under a different value
   * than the one before it gets a new connection.
   */
  sessionKey?: () => unknown;
  now?: () => number;
}

interface Observer {
  next(value: unknown): void;
  error(error: unknown): void;
  complete(): void;
}
interface Unsubscribable {
  unsubscribe(): void;
}
/** The two fields of a tRPC operation this needs. */
export interface RefusedCallOperation {
  type: string;
  path: string;
}
type NextLink = (op: RefusedCallOperation) => { subscribe(observer: Observer): Unsubscribable };

/** The shape of a tRPC link, without importing tRPC. */
export type RefusedCallLink = () => (step: { op: RefusedCallOperation; next: NextLink }) => {
  subscribe(observer: Observer): Unsubscribable;
};

/** The tRPC error code on a client error (`UNAUTHORIZED`, …), or null. */
export function refusalCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const data = (error as { data?: unknown }).data;
  if (typeof data !== "object" || data === null) return null;
  const code = (data as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

export function createRefusedCallLink(options: RefusedCallOptions): RefusedCallLink {
  const now = options.now ?? Date.now;

  let refreshing: Promise<string | null> | null = null;
  let lastRefreshFinishedAt = Number.NEGATIVE_INFINITY;

  /** A token that is newer than `since`, spending at most one refresh however many callers ask. */
  function freshToken(since: number): Promise<string | null> {
    if (refreshing) return refreshing;
    // Already renewed after this call went out (another call's refusal got
    // there first), or only moments ago: use what is there.
    if (lastRefreshFinishedAt >= since || now() - lastRefreshFinishedAt < REAUTH_SPACING_MS) {
      return options.getIdToken();
    }
    refreshing = options.getIdToken(true).finally(() => {
      lastRefreshFinishedAt = now();
      refreshing = null;
    });
    return refreshing;
  }

  let resetting: Promise<void> | null = null;
  let lastResetFinishedAt = Number.NEGATIVE_INFINITY;

  /** Drop the live connection — once for every subscription refused together. */
  function resetStream(since: number): Promise<void> {
    if (resetting) return resetting;
    const reset = options.resetStream;
    // A connection opened after this subscription was refused already
    // presents the new token.
    if (!reset || lastResetFinishedAt >= since) return Promise.resolve();
    resetting = Promise.resolve()
      .then(reset)
      .catch(() => {
        // Could not be dropped cleanly: the restart below still runs, on
        // whatever connection there is.
      })
      .finally(() => {
        lastResetFinishedAt = now();
        resetting = null;
      });
    return resetting;
  }

  let streamKey: unknown;
  let streamKeyKnown = false;

  /** What a subscription must wait for before it starts, if anything. */
  function beforeStream(): Promise<void> | null {
    if (!options.sessionKey) return resetting;
    const key = options.sessionKey();
    const changed = streamKeyKnown && key !== streamKey;
    streamKey = key;
    streamKeyKnown = true;
    // Whoever is signed in now did not open the connection that is there.
    return changed ? resetStream(now()) : resetting;
  }

  /** True when the call should be sent again. */
  async function recover(since: number, stream: boolean): Promise<boolean> {
    let token: string | null;
    try {
      token = await freshToken(since);
    } catch {
      // Could not ask for a new token (offline): the refusal stands.
      return false;
    }
    if (!token) return false; // signed out — the sign-in screen is on its way
    if (stream) await resetStream(since);
    return true;
  }

  return () =>
    ({ op, next }) => ({
      subscribe(observer: Observer): Unsubscribable {
        if (EXEMPT_PREFIXES.some((prefix) => op.path.startsWith(prefix))) return next(op).subscribe(observer);

        const stream = op.type === "subscription";
        let current: Unsubscribable | null = null;
        let stopped = false;
        let resent = false;

        const send = (): void => {
          const sentAt = now();
          let started = false;
          current = next(op).subscribe({
            next(value) {
              started = true;
              observer.next(value);
            },
            error(error) {
              const code = refusalCode(error);
              // When was the token this call relied on last known good? An
              // ordinary call: when it was sent. A stream that was running:
              // right now — the server has just ended it.
              const since =
                code === "UNAUTHORIZED" ? (stream && started ? now() : sentAt) : stream && started && code === "FORBIDDEN" ? now() : null;
              // One resend per call. A stream is different in one way: it can
              // run for hours, and the server may end it more than once (a
              // password change today, a console sign-out tomorrow). So a
              // stream that was restarted and then RAN — it delivered, for
              // longer than the spacing — has earned one more restart. One
              // that is ended again straight away has not: that is passed on.
              const ranSinceRestart = stream && started && now() - sentAt >= REAUTH_SPACING_MS;
              if ((resent && !ranSinceRestart) || since === null) {
                observer.error(error);
                return;
              }
              resent = true;
              void recover(since, stream).then((again) => {
                if (stopped) return;
                if (again) send();
                else observer.error(error);
              });
            },
            complete() {
              observer.complete();
            },
          });
        };
        const wait = stream ? beforeStream() : null;
        if (wait) {
          void wait.then(() => {
            if (!stopped) send();
          });
        } else {
          send();
        }

        return {
          unsubscribe() {
            stopped = true;
            current?.unsubscribe();
          },
        };
      },
    });
}

// ---------------------------------------------------------------------------
// Dropping the live connection

/** The slice of tRPC's WebSocket client this reads. All of it is public API. */
export interface LiveClientLike {
  readonly connection: {
    readonly ws: {
      readonly readyState: number;
      close(): void;
      addEventListener(type: "close", listener: () => void): void;
      removeEventListener(type: "close", listener: () => void): void;
    };
  } | null;
  readonly connectionState: {
    get(): { state: string };
    subscribe(observer: { next(value: { state: string }): void }): Unsubscribable;
  };
}

const WS_CLOSED = 3;

/**
 * Close the WebSocket under tRPC's client and resolve when it is safe to
 * start a subscription on the next one.
 *
 * Closing the raw socket is the one way to make the client connect again —
 * and so send its connection parameters, the token among them, again —
 * WITHOUT ending the subscriptions that are still running: the client itself
 * reopens and resumes those. `client.close()` would complete them silently.
 *
 * Two waits, both bounded:
 *   - for the socket's `close` event (the client only notices then);
 *   - if the client then starts reconnecting by itself (it does when other
 *     subscriptions are still open), until that connection is up. Starting a
 *     subscription in the middle of that reconnect would race it for the
 *     socket.
 */
export function dropLiveConnection(client: LiveClientLike, timeoutMs: number = STREAM_RESET_TIMEOUT_MS): Promise<void> {
  const ws = client.connection?.ws;
  if (!ws || ws.readyState === WS_CLOSED) return Promise.resolve();

  const bounded = (wait: (done: () => void) => () => void): Promise<void> =>
    new Promise((resolve) => {
      let finished = false;
      let cleanup: () => void = () => {};
      const done = (): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        cleanup();
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      cleanup = wait(done);
      if (finished) cleanup();
    });

  return bounded((done) => {
    ws.addEventListener("close", done);
    ws.close();
    return () => ws.removeEventListener("close", done);
  }).then(() => {
    // tRPC's own `close` listener ran before ours (it was added first). If it
    // decided to reconnect, the state is "connecting" by now.
    if (client.connectionState.get().state !== "connecting") return;
    return bounded((done) => {
      const subscription = client.connectionState.subscribe({
        next(value) {
          if (value.state !== "connecting") done();
        },
      });
      return () => subscription.unsubscribe();
    });
  });
}
