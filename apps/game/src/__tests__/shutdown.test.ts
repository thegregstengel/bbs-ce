import { EventEmitter } from "node:events";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SHUTDOWN_GRACE_MS,
  DRAINING_SERVER_OPTIONS,
  createHttpDrain,
  installGracefulShutdown,
  shutdownGraceMs,
  shutdownLameDuckMs,
} from "@bbs/jobs";

/** A stand-in for `process`: signals are emitted by the test, exits are recorded. */
function fakeProcess() {
  const signals = new EventEmitter();
  const exits: number[] = [];
  let onExit: () => void = () => {};
  const exited = new Promise<void>((resolve) => {
    onExit = resolve;
  });
  return {
    exits,
    exited,
    send: (signal: "SIGTERM" | "SIGINT") => signals.emit(signal, signal),
    proc: {
      on: (signal: "SIGTERM" | "SIGINT", handler: (signal: string) => void) => signals.on(signal, handler),
      exit: (code: number) => {
        exits.push(code);
        onExit();
      },
    },
  };
}

const quiet = { info: () => {}, error: () => {} };

describe("SHUTDOWN_GRACE_MS", () => {
  it("falls back when unset, empty or not a positive integer", () => {
    for (const raw of [undefined, "", "0", "-5", "1.5", "soon"]) {
      expect(shutdownGraceMs(raw)).toBe(DEFAULT_SHUTDOWN_GRACE_MS);
    }
    expect(shutdownGraceMs("nope", 1234)).toBe(1234);
  });

  it("honours a positive integer", () => {
    expect(shutdownGraceMs("75000")).toBe(75_000);
  });

  it("defaults under the 10 s Cloud Run and Docker give a container", () => {
    expect(DEFAULT_SHUTDOWN_GRACE_MS).toBeLessThan(10_000);
  });
});

describe("SHUTDOWN_LAME_DUCK_MS", () => {
  it("is off unless it is a non-negative integer", () => {
    for (const raw of [undefined, "", "  ", "-1", "2.5", "soon"]) {
      expect(shutdownLameDuckMs(raw)).toBe(0);
    }
    expect(shutdownLameDuckMs("0")).toBe(0);
    expect(shutdownLameDuckMs("3000")).toBe(3_000);
  });
});

describe("installGracefulShutdown", () => {
  it("drains, then exits 0", async () => {
    const p = fakeProcess();
    const drain = vi.fn(async () => {});
    installGracefulShutdown({ drain, log: quiet, graceMs: 1_000, proc: p.proc });
    expect(drain).not.toHaveBeenCalled();
    p.send("SIGTERM");
    await p.exited;
    expect(drain).toHaveBeenCalledTimes(1);
    expect(p.exits).toEqual([0]);
  });

  it("handles SIGINT the same way", async () => {
    const p = fakeProcess();
    installGracefulShutdown({ drain: async () => {}, log: quiet, graceMs: 1_000, proc: p.proc });
    p.send("SIGINT");
    await p.exited;
    expect(p.exits).toEqual([0]);
  });

  it("ignores a second signal while draining", async () => {
    const p = fakeProcess();
    let finish: () => void = () => {};
    const drain = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    installGracefulShutdown({ drain, log: quiet, graceMs: 1_000, proc: p.proc });
    p.send("SIGTERM");
    p.send("SIGTERM");
    p.send("SIGINT");
    finish();
    await p.exited;
    expect(drain).toHaveBeenCalledTimes(1);
    expect(p.exits).toEqual([0]);
  });

  it("exits 1 when the drain is still going at the deadline", async () => {
    const p = fakeProcess();
    const errors: string[] = [];
    installGracefulShutdown({
      drain: () => new Promise<void>(() => {}), // never settles
      log: { info: () => {}, error: (_obj, msg) => errors.push(msg) },
      graceMs: 30,
      proc: p.proc,
    });
    p.send("SIGTERM");
    await p.exited;
    expect(p.exits).toEqual([1]);
    expect(errors).toEqual(["shutdown: grace period ran out with work still in flight"]);
  });

  it("exits 1 when the drain throws", async () => {
    const p = fakeProcess();
    installGracefulShutdown({
      drain: async () => {
        throw new Error("close failed");
      },
      log: quiet,
      graceMs: 1_000,
      proc: p.proc,
    });
    p.send("SIGTERM");
    await p.exited;
    expect(p.exits).toEqual([1]);
  });
});

describe("lame duck", () => {
  it("runs onSignal at once, then waits before draining", async () => {
    const p = fakeProcess();
    const order: string[] = [];
    let drainedAt = 0;
    installGracefulShutdown({
      onSignal: () => order.push("signal"),
      drain: async () => {
        order.push("drain");
        drainedAt = Date.now();
      },
      log: quiet,
      graceMs: 2_000,
      lameDuckMs: 120,
      proc: p.proc,
    });
    const sent = Date.now();
    p.send("SIGTERM");
    expect(order).toEqual(["signal"]); // synchronous: the health check flips before anything else
    await p.exited;
    expect(order).toEqual(["signal", "drain"]);
    expect(drainedAt - sent).toBeGreaterThanOrEqual(110);
    expect(p.exits).toEqual([0]);
  });

  it("never takes more than half the grace period", async () => {
    const p = fakeProcess();
    let drainedAt = 0;
    installGracefulShutdown({
      drain: async () => {
        drainedAt = Date.now();
      },
      log: quiet,
      graceMs: 200,
      lameDuckMs: 60_000, // misconfigured: longer than the whole grace period
      proc: p.proc,
    });
    const sent = Date.now();
    p.send("SIGTERM");
    await p.exited;
    expect(p.exits).toEqual([0]); // drained, not killed by the deadline
    expect(drainedAt - sent).toBeLessThan(190);
  });

  // The shape the game uses: /health fails during the lame duck while real
  // routes keep answering, so a health-checking proxy stops sending first.
  it("keeps serving while the health check reports draining", async () => {
    const app = Fastify(DRAINING_SERVER_OPTIONS);
    let shuttingDown = false;
    app.get("/health", async (_req, reply) =>
      shuttingDown ? reply.code(503).send({ ok: false, draining: true }) : { ok: true },
    );
    app.get("/work", async () => ({ ok: true }));
    const drainHttp = createHttpDrain(app.server);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("no listen address");
    const base = `http://127.0.0.1:${address.port}`;

    const p = fakeProcess();
    installGracefulShutdown({
      onSignal: () => {
        shuttingDown = true;
      },
      drain: () => drainHttp(() => app.close()),
      log: quiet,
      graceMs: 4_000,
      lameDuckMs: 300,
      proc: p.proc,
    });

    expect((await fetch(`${base}/health`)).status).toBe(200);
    p.send("SIGTERM");
    // Inside the lame duck: health says "going away", work is still done.
    expect((await fetch(`${base}/health`)).status).toBe(503);
    const work = await fetch(`${base}/work`);
    expect(work.status).toBe(200);
    expect(await work.json()).toEqual({ ok: true });

    await p.exited;
    expect(p.exits).toEqual([0]);
    await expect(fetch(`${base}/work`)).rejects.toThrow();
  });
});

// The behaviour the box's restart test was missing, against a real listener
// built the way the game and the worker build theirs.
describe("draining a real Fastify listener", () => {
  async function slowServer(options: object) {
    const app = Fastify(options);
    let entered: () => void = () => {};
    const inHandler = new Promise<void>((resolve) => (entered = resolve));
    app.get("/slow", async () => {
      entered();
      await new Promise((resolve) => setTimeout(resolve, 150));
      return { ok: true };
    });
    const drainHttp = createHttpDrain(app.server);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("no listen address");
    return { app, drainHttp, inHandler, url: `http://127.0.0.1:${address.port}/slow` };
  }

  it("answers the in-flight request, tells the peer to drop the connection, then exits 0", async () => {
    const { app, drainHttp, inHandler, url } = await slowServer(DRAINING_SERVER_OPTIONS);
    const p = fakeProcess();
    installGracefulShutdown({ drain: () => drainHttp(() => app.close()), log: quiet, graceMs: 3_000, proc: p.proc });

    const inFlight = fetch(url); // keep-alive by default, like the proxy in front
    await inHandler;
    const started = Date.now();
    p.send("SIGTERM");

    const res = await inFlight;
    expect(res.status).toBe(200);
    expect(res.headers.get("connection")).toBe("close");
    expect(await res.json()).toEqual({ ok: true });

    await p.exited;
    // Exit 0 = the drain finished by itself. Without createHttpDrain the idle
    // keep-alive socket holds close() open until the deadline and this is 1.
    expect(p.exits).toEqual([0]);
    expect(Date.now() - started).toBeLessThan(2_000);
    // And the listener really is closed: nothing new gets in.
    await expect(fetch(url)).rejects.toThrow();
  });

  it("guards DRAINING_SERVER_OPTIONS: Fastify's default close() cuts the in-flight request", async () => {
    const { app, inHandler, url } = await slowServer({});
    const inFlight = fetch(url);
    await inHandler;
    const closing = app.close();
    // If this ever starts resolving, Fastify's default changed and
    // DRAINING_SERVER_OPTIONS can be retired — until then it is load-bearing.
    await expect(inFlight).rejects.toThrow();
    await closing;
  });
});
