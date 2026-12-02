/**
 * W6 PR B — transport caps through the REAL tRPC Fastify plugin:
 *   #492 WebSocket carries subscriptions only (query/mutation frames refused
 *        with a clean per-id tRPC error; the socket and its live
 *        subscriptions survive).
 *   #493 HTTP batches capped at MAX_BATCH_SIZE.
 *
 * Every other suite drives routers through createCallerFactory, which never
 * touches Fastify or the WS adapter — so this file boots its own server with
 * the production plugin options (transport.ts) and a stub auth context
 * (the bearer/connectionParams token IS the uid; Firebase verification is
 * auth.ts's concern and covered elsewhere). Frames are raw JSON-RPC, exactly
 * what a hand-rolled script would send.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import { fastifyTRPCPlugin } from "@trpc/server/adapters/fastify";
import { createDb, galaxies, seasons, sectors, seedMarketConfig, seedShipCatalog, type Db } from "@bbs/db";
import { createCallerFactory, type RequestContext } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { emitLiveEvent } from "../live.js";
import {
  BATCH_REJECTED_MSG,
  MAX_BATCH_SIZE,
  WS_OP_REJECTED_MSG,
  buildOnError,
  clientFamilyOf,
  transportOf,
} from "../transport.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
let app: FastifyInstance;
let base = "";
const logged: Array<{ level: string; msg: string; obj: Record<string, unknown> }> = [];

function authFor(uid: string | null): RequestContext["auth"] {
  return { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: uid ? `${uid}@test.local` : null };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "transport-tests");
  await seedShipCatalog(db, "transport-tests");

  app = Fastify({ logger: false, maxParamLength: 5000 });
  await app.register(websocket);
  await app.register(fastifyTRPCPlugin, {
    prefix: "/trpc",
    useWSS: true,
    trpcOptions: {
      router: appRouter,
      allowMethodOverride: true,
      maxBatchSize: MAX_BATCH_SIZE,
      onError: buildOnError({
        warn: (obj, msg) => logged.push({ level: "warn", msg, obj: obj as Record<string, unknown> }),
        error: (obj, msg) => logged.push({ level: "error", msg, obj: obj as Record<string, unknown> }),
      }),
      // Mirrors index.ts createContext: same transport discriminator, same
      // UA family, token → uid without Firebase.
      createContext: async (opts: {
        req: { headers: Record<string, string | string[] | undefined> };
        path?: string;
        info?: { connectionParams?: Record<string, string | undefined> | null };
      }): Promise<RequestContext> => {
        const bearer = opts.req.headers.authorization;
        const uid =
          (typeof bearer === "string" ? bearer.replace(/^Bearer /, "") : undefined) ?? opts.info?.connectionParams?.token ?? null;
        return { auth: authFor(uid), db, transport: transportOf(opts), clientFamily: clientFamilyOf(opts.req.headers) };
      },
    },
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  base = `127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await app?.close();
});

/** A player enrolled in a fresh one-sector galaxy (live.events needs one). */
async function enrolledUid(): Promise<{ uid: string; galaxyId: string; playerId: string }> {
  const galaxyId = `xport-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id: galaxyId, name: galaxyId, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id: galaxyId, galaxyId, name: galaxyId, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  const uid = `xport-uid-${randomUUID().slice(0, 14)}`;
  const caller = createCallerFactory(appRouter)({ db, auth: authFor(uid) });
  await caller.player.bootstrap({ displayName: `Xp ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  return { uid, galaxyId, playerId: player.id };
}

/** A raw tRPC WS session authenticated like the mobile client (connectionParams). */
async function openSocket(token: string) {
  const ws = new WebSocket(`ws://${base}/trpc?connectionParams=1`);
  const frames: any[] = [];
  const waiters: Array<() => void> = [];
  ws.addEventListener("message", (e) => {
    frames.push(JSON.parse(String(e.data)));
    waiters.splice(0).forEach((w) => w());
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("ws open failed")), { once: true });
  });
  ws.send(JSON.stringify({ method: "connectionParams", data: { token } }));
  async function frameFor(id: number, pred: (f: any) => boolean = () => true, timeoutMs = 5_000): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = frames.find((f) => f.id === id && pred(f));
      if (hit) return hit;
      if (Date.now() > deadline) throw new Error(`no frame for id ${id}; saw ${JSON.stringify(frames)}`);
      await new Promise<void>((r) => {
        waiters.push(r);
        setTimeout(r, 100);
      });
    }
  }
  return { ws, frames, frameFor, send: (msg: unknown) => ws.send(JSON.stringify(msg)) };
}

describe("#492 WebSocket carries subscriptions only", () => {
  it("refuses query and mutation frames with a clean tRPC error; the subscription on the same socket still streams", async () => {
    const me = await enrolledUid();
    const sock = await openSocket(me.uid);
    try {
      // 1. Subscribe first, so we prove the rejections don't take it down.
      sock.send({ id: 1, method: "subscription", params: { path: "live.events", input: undefined } });
      expect((await sock.frameFor(1)).result).toEqual({ type: "started" });

      // 2. A public query, an authed query and a mutation — all refused.
      logged.length = 0;
      sock.send({ id: 2, method: "query", params: { path: "ping", input: {} } });
      sock.send({ id: 3, method: "query", params: { path: "authedPing", input: { echo: "x" } } });
      sock.send({ id: 4, method: "mutation", params: { path: "player.bootstrap", input: { displayName: "Nope Nope" } } });
      for (const id of [2, 3, 4]) {
        const f = await sock.frameFor(id);
        expect(f.result).toBeUndefined();
        expect(f.error.data.code).toBe("METHOD_NOT_SUPPORTED");
      }
      const rejections = logged.filter((l) => l.msg === WS_OP_REJECTED_MSG);
      expect(rejections.map((l) => [l.obj.path, l.obj.type])).toEqual([
        ["ping", "query"],
        ["authedPing", "query"],
        ["player.bootstrap", "mutation"],
      ]);
      for (const r of rejections) {
        expect(r.level).toBe("warn");
        expect(r.obj).toMatchObject({ transport: "ws" });
        expect(typeof r.obj.clientFamily).toBe("string");
        expect(JSON.stringify(r.obj)).not.toContain(me.uid); // no uid in the line
      }

      // 3. The socket is still open and the subscription still delivers.
      expect(sock.ws.readyState).toBe(WebSocket.OPEN);
      // Presence arming runs before the bus attach — re-emit until it lands.
      const marker = { id: 777, galaxyId: me.galaxyId, playerId: me.playerId, eventType: "CombatResolved", payload: { won: true } };
      const data = sock.frameFor(1, (f) => f.result?.type === "data", 8_000);
      const pump = setInterval(() => emitLiveEvent(marker), 200);
      try {
        expect((await data).result.data).toMatchObject({ id: 777, eventType: "CombatResolved", private: true });
      } finally {
        clearInterval(pump);
      }
    } finally {
      sock.ws.close();
    }
  });

  it("leaves HTTP queries alone", async () => {
    const res = await fetch(`http://${base}/trpc/ping?input=${encodeURIComponent("{}")}`);
    expect(res.status).toBe(200);
  });
});

describe("#493 HTTP batch cap", () => {
  async function postBatch(n: number, ua: string) {
    const paths = Array.from({ length: n }, () => "ping").join(",");
    const body = Object.fromEntries(Array.from({ length: n }, (_, i) => [String(i), {}]));
    return fetch(`http://${base}/trpc/${paths}?batch=1`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": ua },
      body: JSON.stringify(body),
    });
  }

  it("serves the largest batch an official client has produced (27) and a full MAX_BATCH_SIZE batch", async () => {
    for (const n of [27, MAX_BATCH_SIZE]) {
      const res = await postBatch(n, "okhttp/4.9.2");
      expect(res.status).toBe(200);
      expect(((await res.json()) as unknown[]).length).toBe(n);
    }
  });

  it("refuses one past the cap with a 400 and a trpc.batch_rejected line", async () => {
    logged.length = 0;
    const res = await postBatch(MAX_BATCH_SIZE + 1, "Mozilla/5.0 test");
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { data: { code: string } } };
    expect(body.error.data.code).toBe("BAD_REQUEST");
    const line = logged.find((l) => l.msg === BATCH_REJECTED_MSG);
    expect(line?.level).toBe("warn");
    expect(line?.obj).toEqual({ batchSize: MAX_BATCH_SIZE + 1, maxBatchSize: MAX_BATCH_SIZE, clientFamily: "browser" });
  });

  it("caps GET batches too (the console batches over GET)", async () => {
    const n = MAX_BATCH_SIZE + 1;
    const input = encodeURIComponent(JSON.stringify(Object.fromEntries(Array.from({ length: n }, (_, i) => [String(i), {}]))));
    const res = await fetch(`http://${base}/trpc/${Array.from({ length: n }, () => "ping").join(",")}?batch=1&input=${input}`);
    expect(res.status).toBe(400);
  });
});
