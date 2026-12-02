/**
 * Drain on SIGTERM — shared by the game and the worker.
 *
 * Why it exists: node installs no SIGTERM handler of its own. As PID 1 in a
 * container that means the signal is ignored and the process is SIGKILLed when
 * the platform's grace period runs out; behind an init process (the box runs
 * tini) it means node dies on the spot. Either way a request that is in flight
 * at that instant is dropped — one 502 in 40 requests in the box's restart
 * test (deploy/box/README.md).
 *
 * What it does: on the first SIGTERM/SIGINT run `drain` (stop taking new
 * work, let what is in flight finish), then exit 0. If `drain` is still going
 * after `graceMs`, log it and exit 1 rather than wait to be killed — the
 * ceiling must stay under the platform's own (Cloud Run: 10 s; Docker: the
 * service's stop_grace_period, 10 s unless the compose file says otherwise).
 * A second signal while draining is ignored; the deadline is already running.
 *
 * Lame duck (off unless SHUTDOWN_LAME_DUCK_MS is set): between the signal and
 * `drain`, keep serving normally for that long while `onSignal` has flipped
 * the health check to failing. That is how a server behind a proxy that
 * health-checks it (Caddy on the box) gets the proxy to STOP SENDING before
 * the listener closes. Without it, closing reaps "idle" keep-alive sockets
 * that may already hold a request the event loop has not read yet — measured
 * on the staging box as one reset POST per deploy. Cloud Run needs none of
 * this: its front end stops routing to an instance before it signals it.
 */

export interface ShutdownLogger {
  info(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

/** The slice of `process` this needs — injected by the tests. */
export interface ShutdownProcess {
  on(signal: "SIGTERM" | "SIGINT", handler: (signal: string) => void): unknown;
  exit(code: number): unknown;
}

export interface GracefulShutdownOptions {
  /** Stop taking new work, then resolve once in-flight work has finished. */
  drain: () => Promise<void>;
  log: ShutdownLogger;
  /** Hard ceiling on the lame duck plus `drain`, in ms. Defaults to `shutdownGraceMs()`. */
  graceMs?: number;
  /**
   * How long to keep serving after the signal before `drain` starts, in ms.
   * Defaults to `shutdownLameDuckMs()` (0 unless SHUTDOWN_LAME_DUCK_MS is
   * set). Never more than half of `graceMs`, so `drain` always gets its turn.
   */
  lameDuckMs?: number;
  /** Runs once, synchronously, when the signal lands — flip "going away" state here. */
  onSignal?: () => void;
  proc?: ShutdownProcess;
}

/**
 * Fastify options every server that drains must be built with.
 *
 * `forceCloseConnections: false` is load-bearing. Left at its default
 * ("idle"), Fastify 5.10's `close()` takes its `closeAllConnections()` branch
 * on any Node that has that method — which destroys the sockets of requests
 * that are still being served, the exact thing a drain exists to prevent.
 * With `false`, `close()` is just node's `server.close()`: stop accepting,
 * reap idle keep-alive sockets, wait for active requests. Pair it with
 * `createHttpDrain` below. The tests in
 * apps/game/src/__tests__/shutdown.test.ts pin both against a real listener.
 */
export const DRAINING_SERVER_OPTIONS = { forceCloseConnections: false } as const;

/** The slice of node's `http.Server` / `ServerResponse` that `createHttpDrain` uses. */
export interface DrainableResponse {
  readonly headersSent: boolean;
  setHeader(name: string, value: string): unknown;
  once(event: "close", listener: () => void): unknown;
}
export interface DrainableHttpServer {
  on(event: "request", listener: (req: unknown, res: DrainableResponse) => void): unknown;
  closeIdleConnections(): void;
}

/** How often a draining server reaps connections that have just gone idle. */
const IDLE_REAP_INTERVAL_MS = 100;

/**
 * Closing an HTTP server without stranding its keep-alive connections.
 *
 * node's `server.close()` reaps idle sockets ONCE, at the moment it is called.
 * A connection that was busy then goes back to idle keep-alive when its
 * response finishes, and holds `close()` open until `keepAliveTimeout`
 * (72 s under Fastify) — far past any container's grace period. So this
 * tracks the responses in flight and, when the drain starts:
 *   - marks each one `Connection: close`, so the peer (Caddy, the Google
 *     front end) does not reuse that connection for a request we would never
 *     answer; and
 *   - keeps reaping idle sockets until `close` resolves, for responses whose
 *     headers had already gone out.
 *
 * Call it once at boot, before the server takes traffic. It returns the drain
 * step: pass it the function that actually closes the server.
 */
export function createHttpDrain(server: DrainableHttpServer): (close: () => Promise<unknown>) => Promise<void> {
  const inFlight = new Set<DrainableResponse>();
  server.on("request", (_req, res) => {
    inFlight.add(res);
    res.once("close", () => inFlight.delete(res));
  });
  return async (close) => {
    for (const res of inFlight) {
      if (!res.headersSent) res.setHeader("Connection", "close");
    }
    const reaper = setInterval(() => server.closeIdleConnections(), IDLE_REAP_INTERVAL_MS);
    try {
      await close();
    } finally {
      clearInterval(reaper);
    }
  };
}

/** Default ceiling: under Cloud Run's and Docker's 10 s, with room to log and exit. */
export const DEFAULT_SHUTDOWN_GRACE_MS = 8_000;

/**
 * SHUTDOWN_GRACE_MS, when it is a positive integer; otherwise `fallback`. An
 * unset or typoed value changes nothing.
 */
export function shutdownGraceMs(
  raw: string | undefined = process.env.SHUTDOWN_GRACE_MS,
  fallback: number = DEFAULT_SHUTDOWN_GRACE_MS,
): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * SHUTDOWN_LAME_DUCK_MS, when it is a non-negative integer; otherwise 0 (no
 * lame duck). An unset or typoed value changes nothing.
 */
export function shutdownLameDuckMs(raw: string | undefined = process.env.SHUTDOWN_LAME_DUCK_MS): number {
  if (raw === undefined || raw.trim() === "") return 0;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

export function installGracefulShutdown(opts: GracefulShutdownOptions): void {
  const proc: ShutdownProcess = opts.proc ?? process;
  const graceMs = opts.graceMs ?? shutdownGraceMs();
  const lameDuckMs = Math.min(opts.lameDuckMs ?? shutdownLameDuckMs(), Math.floor(graceMs / 2));
  let draining = false;

  const onSignal = (signal: string): void => {
    if (draining) return;
    draining = true;
    const started = Date.now();
    opts.onSignal?.();
    opts.log.info({ signal, graceMs, lameDuckMs }, "shutdown: draining");

    const deadline = setTimeout(() => {
      opts.log.error({ signal, graceMs }, "shutdown: grace period ran out with work still in flight");
      proc.exit(1);
    }, graceMs);
    // Never the thing keeping the process alive.
    deadline.unref();

    // No lame duck: drain starts in this same tick, exactly as before.
    const drained =
      lameDuckMs > 0
        ? new Promise<void>((resolve) => setTimeout(resolve, lameDuckMs)).then(() => opts.drain())
        : opts.drain();
    drained.then(
      () => {
        clearTimeout(deadline);
        opts.log.info({ signal, ms: Date.now() - started }, "shutdown: drained");
        proc.exit(0);
      },
      (err: unknown) => {
        clearTimeout(deadline);
        opts.log.error({ err, signal }, "shutdown: drain failed");
        proc.exit(1);
      },
    );
  };

  proc.on("SIGTERM", onSignal);
  proc.on("SIGINT", onSignal);
}
