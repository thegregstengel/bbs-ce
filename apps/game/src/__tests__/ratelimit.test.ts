/**
 * Rate limiting (security review A20 / F-03) — the HTTP edge, no DB.
 *
 * The vitest suites drive tRPC through `createCallerFactory`, which never
 * touches Fastify, so the limiter cannot skew any other test. That is why this
 * file builds its own Fastify instance: it is the only place the plugin runs.
 */
import { afterEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import {
  bucketFor,
  clientIpOf,
  pathOf,
  registerRateLimit,
  resolveClientIpSource,
  resolveLimits,
  unverifiedUidOf,
  RATE_LIMITS,
} from "../ratelimit.js";

/** An unsigned JWT carrying just a subject — exactly what the keyer reads. */
function fakeToken(sub: string): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "RS256" })}.${b64({ sub })}.signature-not-checked`;
}

/** Boot a throwaway server with tiny ceilings so a bucket fills in a few calls. */
async function buildApp(env: Record<string, string>): Promise<FastifyInstance> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    const app = Fastify({ logger: false });
    await registerRateLimit(app);
    app.get("/health", async () => ({ ok: true }));
    // Stands in for the /ready probe (it lands with v2.0.8): the point under
    // test is that a non-tRPC route is INSIDE the limit, unlike /health.
    app.get("/ready", async () => ({ ok: true, db: "up" }));
    app.get("/trpc/ping", async () => ({ result: { data: { ok: true } } }));
    app.get("/trpc/nav.warpPreview", async () => ({ result: { data: {} } }));
    app.get("/trpc/player.me", async () => ({ result: { data: {} } }));
    await app.ready();
    return app;
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

let app: FastifyInstance | null = null;
afterEach(async () => {
  await app?.close();
  app = null;
});

describe("bucket classification", () => {
  it("strips the query string before classifying", () => {
    expect(pathOf("/trpc/ping?input=%7B%7D")).toBe("/trpc/ping");
  });

  it("puts the expensive procedures in their own bucket", () => {
    expect(bucketFor("/trpc/nav.warpPreview")).toBe("expensive");
    expect(bucketFor("/trpc/nav.scanner")).toBe("expensive");
    expect(bucketFor("/trpc/player.search")).toBe("expensive");
    expect(bucketFor("/trpc/screens.leaderboard")).toBe("expensive");
    expect(bucketFor("/trpc/utilities.search")).toBe("expensive");
  });

  it("bills a whole tRPC batch to the expensive bucket if any member is expensive", () => {
    expect(bucketFor("/trpc/trade.quote,nav.warpPreview?batch=1")).toBe("expensive");
    expect(bucketFor("/trpc/trade.quote,player.me?batch=1")).toBe("default");
  });

  it("classifies a percent-encoded procedure name as the procedure tRPC will run", () => {
    // Fastify decodes the path parameter and tRPC decodes it again, so these
    // RUN the expensive procedure / ping; they must be billed as such.
    expect(bucketFor("/trpc/nav%2EwarpPreview")).toBe("expensive");
    expect(bucketFor("/trpc/nav%252EwarpPreview")).toBe("expensive"); // encoded twice
    expect(bucketFor("/trpc/%6Eav.scanner")).toBe("expensive");
    expect(bucketFor("/trpc/screens%2Eleaderboard")).toBe("expensive");
    expect(bucketFor("/trpc/trade.quote%2Cnav.warpPreview?batch=1")).toBe("expensive"); // encoded comma
    expect(bucketFor("/trpc/pi%6Eg")).toBe("ping");
    // Plain names are untouched, and an undecodable sequence is classified as written.
    expect(bucketFor("/trpc/trade.quote")).toBe("default");
    expect(bucketFor("/trpc/trade.quote%")).toBe("default");
    expect(bucketFor("/trpc/%E0%A4%A")).toBe("default");
  });

  it("keeps ping, non-tRPC routes and WS upgrades on their own buckets", () => {
    expect(bucketFor("/trpc/ping?input=%7B%7D")).toBe("ping");
    expect(bucketFor("/ready")).toBe("probe");
    expect(bucketFor("/trpc")).toBe("connect");
  });
});

describe("client identification", () => {
  it("reads the real client IP as the second-from-last XFF entry", () => {
    // Google's front end appends: <client-supplied…>, <real client>, <LB>.
    expect(clientIpOf({ headers: { "x-forwarded-for": "9.9.9.9, 203.0.113.7, 10.0.0.1" } })).toBe("203.0.113.7");
    expect(clientIpOf({ headers: { "x-forwarded-for": "203.0.113.7, 10.0.0.1" } })).toBe("203.0.113.7");
  });

  it("falls back to the socket address with no proxy in front", () => {
    expect(clientIpOf({ headers: {}, ip: "127.0.0.1" })).toBe("127.0.0.1");
  });

  it("behind our own proxy, trusts only the LAST XFF entry", () => {
    // The box's Caddy overwrites the header with the TCP peer, so one entry is
    // the normal case…
    expect(clientIpOf({ headers: { "x-forwarded-for": "203.0.113.7" } }, "proxy")).toBe("203.0.113.7");
    // …and if a caller-supplied value ever rides along, it is to the LEFT and
    // must be ignored. Read as `gfe`, this header would return the forgery.
    const forged = { headers: { "x-forwarded-for": "9.9.9.9, 203.0.113.7" } };
    expect(clientIpOf(forged, "proxy")).toBe("203.0.113.7");
    expect(clientIpOf(forged, "gfe")).toBe("9.9.9.9");
    expect(clientIpOf({ headers: {}, ip: "127.0.0.1" }, "proxy")).toBe("127.0.0.1");
  });

  it("switches XFF shape only on the literal CLIENT_IP_SOURCE=proxy", () => {
    expect(resolveClientIpSource({})).toBe("gfe");
    expect(resolveClientIpSource({ CLIENT_IP_SOURCE: "proxy" })).toBe("proxy");
    expect(resolveClientIpSource({ CLIENT_IP_SOURCE: "Proxy" })).toBe("gfe");
    expect(resolveClientIpSource({ CLIENT_IP_SOURCE: "caddy" })).toBe("gfe");
  });

  it("reads the uid off an unverified bearer, and rejects anything malformed", () => {
    expect(unverifiedUidOf(`Bearer ${fakeToken("uid-abc")}`)).toBe("uid-abc");
    expect(unverifiedUidOf("Bearer not-a-jwt")).toBeNull();
    expect(unverifiedUidOf(undefined)).toBeNull();
  });
});

describe("limit overrides", () => {
  it("defaults to the documented ceilings and honours RATE_LIMIT_<BUCKET>", () => {
    expect(resolveLimits({})).toEqual({ ...RATE_LIMITS });
    expect(resolveLimits({ RATE_LIMIT_EXPENSIVE: "5" }).expensive).toBe(5);
    expect(resolveLimits({ RATE_LIMIT_EXPENSIVE: "nope" }).expensive).toBe(RATE_LIMITS.expensive);
  });
});

describe("the limiter over HTTP", () => {
  it("429s once a bucket is spent, with a message that says what happened", async () => {
    app = await buildApp({ RATE_LIMIT_DEFAULT: "3" });
    const auth = `Bearer ${fakeToken("uid-burner")}`;
    for (let i = 0; i < 3; i++) {
      const res = await app.inject({ method: "GET", url: "/trpc/player.me", headers: { authorization: auth } });
      expect(res.statusCode).toBe(200);
    }
    const blocked = await app.inject({ method: "GET", url: "/trpc/player.me", headers: { authorization: auth } });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().message).toMatch(/limit 3 per minute/);
  });

  it("keeps the expensive bucket separate from ordinary play", async () => {
    app = await buildApp({ RATE_LIMIT_DEFAULT: "3", RATE_LIMIT_EXPENSIVE: "2" });
    const auth = `Bearer ${fakeToken("uid-mapper")}`;
    for (let i = 0; i < 2; i++) {
      expect((await app.inject({ url: "/trpc/nav.warpPreview", headers: { authorization: auth } })).statusCode).toBe(200);
    }
    // Expensive is spent…
    expect((await app.inject({ url: "/trpc/nav.warpPreview", headers: { authorization: auth } })).statusCode).toBe(429);
    // …and the player can still trade, fly, and talk.
    expect((await app.inject({ url: "/trpc/player.me", headers: { authorization: auth } })).statusCode).toBe(200);
  });

  it("buckets per uid, not per connection — one script cannot starve another player", async () => {
    app = await buildApp({ RATE_LIMIT_DEFAULT: "2" });
    const noisy = `Bearer ${fakeToken("uid-noisy")}`;
    const quiet = `Bearer ${fakeToken("uid-quiet")}`;
    await app.inject({ url: "/trpc/player.me", headers: { authorization: noisy } });
    await app.inject({ url: "/trpc/player.me", headers: { authorization: noisy } });
    expect((await app.inject({ url: "/trpc/player.me", headers: { authorization: noisy } })).statusCode).toBe(429);
    expect((await app.inject({ url: "/trpc/player.me", headers: { authorization: quiet } })).statusCode).toBe(200);
  });

  it("limits unauthenticated callers per client IP", async () => {
    app = await buildApp({ RATE_LIMIT_DEFAULT: "2" });
    const from = (ip: string) => ({ "x-forwarded-for": `${ip}, 10.0.0.1` });
    await app.inject({ url: "/trpc/player.me", headers: from("203.0.113.5") });
    await app.inject({ url: "/trpc/player.me", headers: from("203.0.113.5") });
    expect((await app.inject({ url: "/trpc/player.me", headers: from("203.0.113.5") })).statusCode).toBe(429);
    expect((await app.inject({ url: "/trpc/player.me", headers: from("203.0.113.6") })).statusCode).toBe(200);
  });

  it("leaves /health alone (Cloud Run probes it) but holds /ready inside the limit", async () => {
    app = await buildApp({ RATE_LIMIT_PROBE: "2" });
    for (let i = 0; i < 25; i++) {
      expect((await app.inject({ url: "/health" })).statusCode).toBe(200);
    }
    expect((await app.inject({ url: "/ready" })).statusCode).toBe(200);
    expect((await app.inject({ url: "/ready" })).statusCode).toBe(200);
    expect((await app.inject({ url: "/ready" })).statusCode).toBe(429);
  });

  it("keeps the deploy smoke test's exact ping URL working, on its own cheap bucket", async () => {
    app = await buildApp({ RATE_LIMIT_PING: "2", RATE_LIMIT_DEFAULT: "1" });
    // The literal call from .github/workflows/deploy.yml.
    const res = await app.inject({ method: "GET", url: "/trpc/ping?input=%7B%7D" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('"ok":true');
    // Spending the ping bucket must not have touched the default one.
    await app.inject({ url: "/trpc/ping?input=%7B%7D" });
    expect((await app.inject({ url: "/trpc/ping?input=%7B%7D" })).statusCode).toBe(429);
    expect((await app.inject({ url: "/trpc/player.me" })).statusCode).toBe(200);
  });

  it("can be switched off entirely for a load test or an incident", async () => {
    app = await buildApp({ RATE_LIMIT_ENABLED: "false", RATE_LIMIT_DEFAULT: "1" });
    for (let i = 0; i < 5; i++) {
      expect((await app.inject({ url: "/trpc/player.me" })).statusCode).toBe(200);
    }
  });
});
