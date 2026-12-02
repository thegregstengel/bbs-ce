/**
 * Transport caps for the tRPC plugin (W6 PR B: #492 + #493) — the pieces of
 * the plugin options that are policy, kept out of index.ts so the
 * integration test boots the SAME options against a throwaway Fastify.
 *
 * - WS carries subscriptions only. The guard itself is the base-procedure
 *   middleware in @bbs/contracts (`WS_SUBSCRIPTIONS_ONLY_MESSAGE`); this file
 *   tags the context with its transport and logs the rejection.
 * - HTTP batches are capped at MAX_BATCH_SIZE procedures (tRPC rejects the
 *   whole request with BAD_REQUEST before creating a context).
 *
 * Both rejections emit ONE structured warn line carrying the client UA family
 * — never a uid, token or IP — so "did an official client trip this?" is a
 * log query, not a guess.
 */
import type { TRPCError } from "@trpc/server";
import { WS_SUBSCRIPTIONS_ONLY_MESSAGE, internalErrorRef } from "@bbs/contracts";
import { clientFamily, type ClientFamily } from "./appcheck.js";

/**
 * Max procedures in one HTTP batch (#493). The issue proposed 32; prod
 * request logs 2026-09-25 → 10-09 (every /trpc URL with ≥16 procedures,
 * all UAs) topped out at 27 — the web Corps tab re-firing its query set
 * four times in one tick — and official screens repeat their query sets
 * 3–4× on re-render, so a slower device can exceed today's peak. 64 keeps
 * >2× headroom over the observed max while still cutting the old ceiling
 * (maxParamLength 5000 ≈ 300+ procedures per POST) by ~5×.
 */
export const MAX_BATCH_SIZE = 64;

/** Log line msg for a non-subscription op refused on the WebSocket. */
export const WS_OP_REJECTED_MSG = "ws.op_rejected";
/** Log line msg for an HTTP batch refused for size. */
export const BATCH_REJECTED_MSG = "trpc.batch_rejected";

/**
 * HTTP or WS? The Fastify HTTP route always passes the `/trpc/:path` param;
 * the WS connection handler is invoked with the raw IncomingMessage and no
 * path. Same discriminator the appcheck.observe line has always used.
 */
export function transportOf(opts: { path?: string }): "http" | "ws" {
  return typeof opts.path === "string" ? "http" : "ws";
}

type HeaderBag = Record<string, string | string[] | undefined>;

export function clientFamilyOf(headers: HeaderBag | undefined): ClientFamily {
  const raw = headers?.["user-agent"];
  return clientFamily(Array.isArray(raw) ? raw[0] : raw);
}

/** Procedures in a `/trpc/a,b,c?batch=1` URL; 0 when it isn't a batch call. */
export function batchSizeOf(url: string | undefined): number {
  if (!url) return 0;
  const q = url.indexOf("?");
  const search = q === -1 ? "" : url.slice(q + 1);
  if (!new URLSearchParams(search).has("batch")) return 0;
  const path = (q === -1 ? url : url.slice(0, q)).replace(/^.*\/trpc\/?/, "");
  return path ? path.split(",").length : 0;
}

export interface TransportLogger {
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

/**
 * The plugin's onError: the two rejection lines above, plus the existing
 * full-detail log for scrubbed 500s (see contracts errorFormatter).
 */
export function buildOnError(log: TransportLogger) {
  return function onError({
    error,
    path,
    type,
    ctx,
    req,
  }: {
    error: TRPCError;
    path: string | undefined;
    type: string;
    ctx?: { transport?: "http" | "ws"; clientFamily?: string } | undefined;
    req?: unknown;
  }): void {
    const r = req as { headers?: HeaderBag; url?: string } | undefined;
    if (error.code === "METHOD_NOT_SUPPORTED" && error.message === WS_SUBSCRIPTIONS_ONLY_MESSAGE) {
      log.warn(
        { path: path ?? null, type, transport: "ws", clientFamily: ctx?.clientFamily ?? clientFamilyOf(r?.headers) },
        WS_OP_REJECTED_MSG,
      );
      return;
    }
    if (error.code === "BAD_REQUEST") {
      const batchSize = batchSizeOf(r?.url);
      if (batchSize > MAX_BATCH_SIZE) {
        log.warn({ batchSize, maxBatchSize: MAX_BATCH_SIZE, clientFamily: clientFamilyOf(r?.headers) }, BATCH_REJECTED_MSG);
      }
      return;
    }
    // The other half of the scrub: the contracts errorFormatter strips a 500's
    // message before it leaves the process, so the FULL detail (raw message,
    // stack, cause) has to be logged here or it's lost. `errorRef` matches the
    // ref the caller was handed — that's how support finds this line.
    if (error.code !== "INTERNAL_SERVER_ERROR") return;
    const cause = error.cause as Error | undefined;
    log.error(
      { err: error, errorRef: internalErrorRef(error), path: path ?? null, type, causeMessage: cause?.message ?? null },
      "trpc internal error",
    );
  };
}
