/**
 * The built-in-accounts calls (`auth.*`, plan §4.2) — the wire and nothing
 * else.
 *
 * WHY THIS IS NOT `services/trpc.ts`. The app's API transport takes its
 * bearer token from the auth facade. A sign-in call that went through it
 * would ask the facade for a token while the facade is waiting for that same
 * sign-in — and a refresh would wait on itself. These calls are also the only
 * ones that must send and receive the refresh cookie, and must never be
 * retried by anything (wrong credentials answer `UNAUTHORIZED`; a second
 * `auth.refresh` with the same cookie ends the session). None carries a
 * bearer — except `auth.changePassword`, which is the signed-in account's
 * own and is handed its access token by the caller. So they are plain
 * `fetch` calls, one request each, spoken in tRPC's unbatched HTTP shape:
 *
 *   query     GET  <base>/trpc/auth.methods            → { result: { data } }
 *   mutation  POST <base>/trpc/auth.signIn  (JSON body) → { result: { data } }
 *   failure   any status                                → { error: { message, data: { code } } }
 *
 * `credentials: "same-origin"` is what lets the browser store and send the
 * `bbs_refresh` cookie (HttpOnly, SameSite=Strict, Path=/trpc). A self-hosted
 * page and its API are one origin by construction (services/apiBase.ts).
 *
 * Types are imported from the contract; no contract code runs here.
 */
import type { AuthMethodsOutput, AuthSessionOutput } from "@bbs/contracts/schemas";

/**
 * What went wrong, in terms a screen can act on. `message` is the server's
 * own sentence when it sent one (taken name, screened name, wrong
 * credentials, disabled account) — screens show it as it is.
 */
export type LocalAuthErrorKind =
  /** `UNAUTHORIZED`: wrong login name or password, or a session that has ended. */
  | "unauthorized"
  /**
   * `FORBIDDEN`: the account is disabled; sign-up is closed or the invite
   * code is wrong; or (`changePassword`) the current password is wrong.
   */
  | "forbidden"
  /** `CONFLICT`: the login name is taken. */
  | "conflict"
  /** `BAD_REQUEST`: the server refused the input (name rules, password length). */
  | "invalid"
  /** `TOO_MANY_REQUESTS`: slow down. */
  | "rateLimited"
  /** `PRECONDITION_FAILED` / `NOT_FOUND`: this server does not run built-in accounts. */
  | "unavailable"
  /** The request never got an answer, or the answer was not the API's. */
  | "network"
  /** Anything else, including a server fault. */
  | "server";

export class LocalAuthError extends Error {
  readonly kind: LocalAuthErrorKind;
  /** The tRPC error code when the server gave one (`UNAUTHORIZED`, …). */
  readonly code: string | null;

  constructor(kind: LocalAuthErrorKind, message: string, code: string | null = null) {
    super(message);
    this.name = "LocalAuthError";
    this.kind = kind;
    this.code = code;
  }

  /**
   * True when the server said the session (or the credentials) are no good —
   * as opposed to "could not ask" or "the server fell over". Only this means
   * signed out.
   */
  get rejected(): boolean {
    return this.kind === "unauthorized" || this.kind === "forbidden";
  }
}

const KIND_BY_CODE: Record<string, LocalAuthErrorKind> = {
  UNAUTHORIZED: "unauthorized",
  FORBIDDEN: "forbidden",
  CONFLICT: "conflict",
  BAD_REQUEST: "invalid",
  TOO_MANY_REQUESTS: "rateLimited",
  PRECONDITION_FAILED: "unavailable",
  NOT_FOUND: "unavailable",
};

/** A usable session plus how long its access token lasts, measured on the server's clock. */
export interface LocalSessionResult {
  session: AuthSessionOutput;
  /**
   * Milliseconds the access token is good for, counted from when the answer
   * arrived. Computed from the response's `Date` header when there is one, so
   * a player whose computer clock is wrong still refreshes at the right time.
   */
  accessTokenTtlMs: number;
}

export interface LocalAuthApi {
  methods(): Promise<AuthMethodsOutput>;
  /** `inviteCode`: only on a BBS whose sign-up asks for one (`auth.methods`); left out of the request when absent. */
  signUp(input: { loginName: string; password: string; inviteCode?: string }): Promise<LocalSessionResult>;
  signIn(input: { loginName: string; password: string }): Promise<LocalSessionResult>;
  /** Spend the refresh cookie for a new session. NEVER call twice at once — see crossTab.ts. */
  refresh(): Promise<LocalSessionResult>;
  signOut(): Promise<void>;
  /**
   * Change the signed-in account's password. The ONE call here that carries a
   * bearer: `accessToken` is the account's current access token. The server
   * ends every session of the account and answers with a new one (its
   * refresh token in the cookie, like a sign-in) — so, like a sign-in, it
   * runs under the cookie lock. A wrong current password is `FORBIDDEN`.
   */
  changePassword?(input: { currentPassword: string; newPassword: string }, accessToken: string): Promise<LocalSessionResult>;
  /**
   * Set a new password with the sysop's one-time code. Does NOT sign in, and
   * the server drops this browser's refresh cookie. Every way the code can
   * fail — unknown login name, wrong, expired, used — is one `UNAUTHORIZED`.
   */
  redeemResetCode?(input: { loginName: string; code: string; newPassword: string }): Promise<void>;
}

/** The slice of `fetch` used here, so a test can stand in for it. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; credentials: "same-origin" },
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export interface LocalAuthApiOptions {
  /**
   * The API's base URL (`https://bbs.example`, no trailing slash). A function
   * so that it is resolved when a call is made, not when the module loads; if
   * it throws (no usable page origin) the call fails as a network error.
   */
  baseUrl: () => string;
  /** Defaults to the global `fetch`. */
  fetch?: FetchLike;
  /** Extra request headers (the client-identity header). Never an Authorization header. */
  headers?: Record<string, string>;
  /** The local clock, for the fallback when a response has no `Date` header. */
  now?: () => number;
}

/** Shortest and longest access-token lifetime we will believe. */
const MIN_TTL_MS = 30_000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * tRPC answers a zod failure with the issue list as a JSON string. A person
 * should see the first issue's sentence, not the JSON.
 */
export function readableMessage(message: string): string {
  const trimmed = message.trim();
  if (!trimmed.startsWith("[")) return message;
  try {
    const issues: unknown = JSON.parse(trimmed);
    if (Array.isArray(issues) && isRecord(issues[0]) && typeof issues[0].message === "string") {
      return issues[0].message;
    }
  } catch {
    // Not JSON after all — show it as it came.
  }
  return message;
}

function parseSession(data: unknown): AuthSessionOutput | null {
  if (!isRecord(data)) return null;
  const { uid, loginName, accessToken, accessTokenExpiresAt, refreshTokenExpiresAt } = data;
  if (
    typeof uid !== "string" || uid.length === 0 ||
    typeof loginName !== "string" ||
    typeof accessToken !== "string" || accessToken.length === 0 ||
    typeof accessTokenExpiresAt !== "string" ||
    typeof refreshTokenExpiresAt !== "string"
  ) {
    return null;
  }
  return {
    uid,
    loginName,
    accessToken,
    accessTokenExpiresAt,
    // Cookie transport: the token is in the Set-Cookie header and this is
    // null. Whatever arrives here is dropped — the page never holds one.
    refreshToken: null,
    refreshTokenExpiresAt,
  };
}

export function createLocalAuthApi(options: LocalAuthApiOptions): LocalAuthApi {
  const now = options.now ?? Date.now;
  const extraHeaders = options.headers ?? {};

  async function call(procedure: string, kind: "query" | "mutation", input?: unknown, bearer?: string): Promise<unknown> {
    let status: number;
    let text: string;
    let dateHeader: string | null;
    try {
      const doFetch = options.fetch ?? (globalThis.fetch as unknown as FetchLike | undefined);
      if (!doFetch) throw new Error("fetch is not available");
      const response = await doFetch(`${options.baseUrl()}/trpc/${procedure}`, {
        method: kind === "query" ? "GET" : "POST",
        headers: {
          ...extraHeaders,
          ...(kind === "mutation" ? { "content-type": "application/json" } : {}),
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        },
        ...(kind === "mutation" ? { body: JSON.stringify(input ?? {}) } : {}),
        credentials: "same-origin",
      });
      status = response.status;
      dateHeader = response.headers.get("date");
      text = await response.text();
    } catch (cause) {
      throw new LocalAuthError(
        "network",
        "Could not reach the server. Check your connection and try again.",
      );
    }

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      // HTML from a proxy, an empty body: not the API speaking.
      throw new LocalAuthError(
        status >= 500 ? "server" : "network",
        status >= 500
          ? "The server had a problem. Please try again in a moment."
          : "The server gave an answer this page does not understand.",
      );
    }

    if (isRecord(body) && isRecord(body.error)) {
      const data = isRecord(body.error.data) ? body.error.data : {};
      const code = typeof data.code === "string" ? data.code : null;
      const kindOfError: LocalAuthErrorKind = (code && KIND_BY_CODE[code]) || "server";
      const message =
        kindOfError !== "server" && typeof body.error.message === "string" && body.error.message.length > 0
          ? readableMessage(body.error.message)
          : "The server had a problem. Please try again in a moment.";
      throw new LocalAuthError(kindOfError, message, code);
    }

    if (status === 429) {
      // The rate limiter answers before tRPC does, in its own shape.
      throw new LocalAuthError("rateLimited", "Too many attempts. Please wait a moment and try again.");
    }
    if (status < 200 || status >= 300 || !isRecord(body) || !isRecord(body.result)) {
      throw new LocalAuthError(
        status >= 500 ? "server" : "network",
        "The server gave an answer this page does not understand.",
      );
    }
    return { data: body.result.data, dateHeader };
  }

  async function sessionCall(procedure: string, input: unknown, bearer?: string): Promise<LocalSessionResult> {
    const { data, dateHeader } = (await call(procedure, "mutation", input, bearer)) as {
      data: unknown;
      dateHeader: string | null;
    };
    const session = parseSession(data);
    if (!session) {
      throw new LocalAuthError("server", "The server gave an answer this page does not understand.");
    }
    // Lifetime on the SERVER's clock when it told us the time, else ours.
    const serverNow = dateHeader ? Date.parse(dateHeader) : NaN;
    const reference = Number.isFinite(serverNow) ? serverNow : now();
    const expires = Date.parse(session.accessTokenExpiresAt);
    let ttl = Number.isFinite(expires) ? expires - reference : NaN;
    // A `Date` header has one-second resolution and clocks lie; never believe
    // a lifetime so short the page would refresh on every request, or so long
    // it would outlive the token.
    if (!Number.isFinite(ttl) || ttl < MIN_TTL_MS) ttl = MIN_TTL_MS;
    if (ttl > MAX_TTL_MS) ttl = MAX_TTL_MS;
    return { session, accessTokenTtlMs: ttl };
  }

  return {
    async methods(): Promise<AuthMethodsOutput> {
      const { data } = (await call("auth.methods", "query")) as { data: unknown };
      if (!isRecord(data) || (data.mode !== "local" && data.mode !== "firebase")) {
        throw new LocalAuthError("server", "The server gave an answer this page does not understand.");
      }
      return data as unknown as AuthMethodsOutput;
    },
    // `refreshTransport` is left out on purpose: the default is the cookie.
    signUp: (input) =>
      sessionCall("auth.signUp", {
        loginName: input.loginName,
        password: input.password,
        ...(input.inviteCode !== undefined ? { inviteCode: input.inviteCode } : {}),
      }),
    signIn: (input) => sessionCall("auth.signIn", { loginName: input.loginName, password: input.password }),
    refresh: () => sessionCall("auth.refresh", {}),
    async signOut(): Promise<void> {
      await call("auth.signOut", "mutation", {});
    },
    changePassword: (input, accessToken) =>
      sessionCall("auth.changePassword", { currentPassword: input.currentPassword, newPassword: input.newPassword }, accessToken),
    async redeemResetCode(input): Promise<void> {
      await call("auth.redeemResetCode", "mutation", { loginName: input.loginName, code: input.code, newPassword: input.newPassword });
    },
  };
}
