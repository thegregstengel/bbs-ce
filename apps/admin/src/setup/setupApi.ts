/**
 * The two `setup.*` calls (plan §6.1) — the wire and nothing else.
 *
 * WHY PLAIN `fetch` AND NOT THE CONSOLE'S tRPC CLIENT. `setup.claim` carries
 * the one-time setup code and a new password. It must be sent exactly once
 * (a wrong code costs one of the code's tries; nothing may retry it), it must
 * not ride in a batch with other calls, and the address limit answers it with
 * a 429 that is not a tRPC error. That is the same list of reasons the
 * `auth.*` calls have their own wire (`localAuthApi.ts` in the web client),
 * and this file speaks the same unbatched shape:
 *
 *   query     GET  <base>/trpc/setup.status            → { result: { data } }
 *   mutation  POST <base>/trpc/setup.claim (JSON body)  → { result: { data } }
 *   failure   any status                               → { error: { message, data: { code } } }
 *
 * `setup.*` EXISTS ONLY ON A SELF-HOSTED SERVER. Nothing in the hosted
 * console builds one of these: this module is reachable from the self-hosted
 * entry only (`src/__tests__/boundaries.test.ts`).
 *
 * Nothing here logs, stores or puts in a URL what it is given.
 */
import type { SetupClaimInput, SetupClaimOutput, SetupStatusOutput } from "@bbs/contracts/schemas";
import { readableMessage } from "@web-client/services/auth/localAuthApi";

export type SetupErrorKind =
  /** `UNAUTHORIZED`: the code does not work — wrong, used up, or the server already has an owner. One answer for all. */
  | "unauthorized"
  /** `CONFLICT`: the login name is taken. */
  | "conflict"
  /** `BAD_REQUEST`: the login name, password or captain name breaks a rule; the message says which. */
  | "invalid"
  /** 429 from the address limit, or the server is busy hashing: wait and try again. */
  | "rateLimited"
  /** `NOT_FOUND`: this server has no setup step (it is not a self-hosted BBS). */
  | "absent"
  /** The request never got an answer, or the answer was not the API's. */
  | "network"
  /** Anything else, including a server fault. */
  | "server";

export class SetupApiError extends Error {
  readonly kind: SetupErrorKind;
  /** Seconds the server asked us to wait (`Retry-After`), when it said. */
  readonly retryAfterSeconds: number | null;

  constructor(kind: SetupErrorKind, message: string, retryAfterSeconds: number | null = null) {
    super(message);
    this.name = "SetupApiError";
    this.kind = kind;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

const KIND_BY_CODE: Record<string, SetupErrorKind> = {
  UNAUTHORIZED: "unauthorized",
  CONFLICT: "conflict",
  BAD_REQUEST: "invalid",
  TOO_MANY_REQUESTS: "rateLimited",
  NOT_FOUND: "absent",
};

export interface SetupApi {
  status(): Promise<SetupStatusOutput>;
  /**
   * Trade the setup code for the first owner. `headers` carries the signed-in
   * account's bearer with bring-your-own Firebase; built-in accounts send none.
   */
  claim(input: SetupClaimInput, headers?: Record<string, string>): Promise<SetupClaimOutput>;
}

/** The slice of `fetch` used here, so a test can stand in for it. */
export type SetupFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; credentials: "same-origin" },
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export interface SetupApiOptions {
  /** The API's base URL, no trailing slash. Resolved per call; a throw is a network error. */
  baseUrl: () => string;
  /** Defaults to the global `fetch`. */
  fetch?: SetupFetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const NOT_UNDERSTOOD = "The server gave an answer this page does not understand.";
const SERVER_FAULT = "The server had a problem. Please try again in a moment.";

export function createSetupApi(options: SetupApiOptions): SetupApi {
  async function call(procedure: string, kind: "query" | "mutation", input?: unknown, headers: Record<string, string> = {}): Promise<unknown> {
    let status: number;
    let text: string;
    let retryAfter: string | null;
    try {
      const doFetch = options.fetch ?? (globalThis.fetch as unknown as SetupFetch | undefined);
      if (!doFetch) throw new Error("fetch is not available");
      const response = await doFetch(`${options.baseUrl()}/trpc/${procedure}`, {
        method: kind === "query" ? "GET" : "POST",
        headers: { ...headers, ...(kind === "mutation" ? { "content-type": "application/json" } : {}) },
        ...(kind === "mutation" ? { body: JSON.stringify(input ?? {}) } : {}),
        credentials: "same-origin",
      });
      status = response.status;
      retryAfter = response.headers.get("retry-after");
      text = await response.text();
    } catch {
      throw new SetupApiError("network", "Could not reach the server. Check your connection and try again.");
    }

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new SetupApiError(status >= 500 ? "server" : "network", status >= 500 ? SERVER_FAULT : NOT_UNDERSTOOD);
    }

    const seconds = retryAfter !== null && /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter.trim()) : null;

    if (isRecord(body) && isRecord(body.error)) {
      const data = isRecord(body.error.data) ? body.error.data : {};
      const code = typeof data.code === "string" ? data.code : null;
      const errorKind: SetupErrorKind = (code && KIND_BY_CODE[code]) || "server";
      const message =
        errorKind !== "server" && typeof body.error.message === "string" && body.error.message.length > 0
          ? readableMessage(body.error.message)
          : SERVER_FAULT;
      throw new SetupApiError(errorKind, message, seconds);
    }
    if (status === 429) {
      // The address limit answers before tRPC does, in its own shape.
      throw new SetupApiError("rateLimited", "Too many attempts from this address.", seconds);
    }
    if (status < 200 || status >= 300 || !isRecord(body) || !isRecord(body.result)) {
      throw new SetupApiError(status >= 500 ? "server" : "network", NOT_UNDERSTOOD);
    }
    return body.result.data;
  }

  return {
    async status(): Promise<SetupStatusOutput> {
      const data = await call("setup.status", "query");
      if (
        !isRecord(data) ||
        typeof data.claimed !== "boolean" ||
        typeof data.hasSeason !== "boolean" ||
        typeof data.building !== "boolean" ||
        (data.authMode !== "local" && data.authMode !== "firebase")
      ) {
        throw new SetupApiError("server", NOT_UNDERSTOOD);
      }
      return { claimed: data.claimed, hasSeason: data.hasSeason, building: data.building, authMode: data.authMode };
    },

    async claim(input, headers): Promise<SetupClaimOutput> {
      const data = await call("setup.claim", "mutation", input, headers);
      if (!isRecord(data) || typeof data.userId !== "string" || data.role !== "owner") {
        throw new SetupApiError("server", NOT_UNDERSTOOD);
      }
      // The session the server may have attached is NOT passed on: the caller
      // signs in through the auth facade instead (claimForm.ts says why), so
      // no token from this answer outlives this function.
      return { userId: data.userId, role: "owner", session: null };
    },
  };
}
