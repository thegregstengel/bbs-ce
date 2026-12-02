/**
 * Where the game API lives — THE one place the client decides it.
 *
 * Hosted web, Android and local `expo start`: the URL inlined at bundle time
 * (`EXPO_PUBLIC_GAME_URL`), and when a build has none, official staging. That
 * fallback is what a bare `expo start` has always relied on and is unchanged.
 *
 * Self-hosted (`window.__BBS__.selfHosted`, plan §5.1): the page's own origin,
 * always. The baked-in URL and the staging fallback are not consulted at all —
 * a sysop's players must never be sent to the official game's API, which is
 * what an image built without a URL would otherwise have done (found by the
 * spike, plan §12.4). If the origin cannot be read there is no safe answer,
 * so this throws rather than guess.
 *
 * Pure: every input is a parameter, so both branches are unit-tested without
 * a browser.
 */

import { STAGING_API_FALLBACK } from "./hosted/apiFallback";

/** Used only when a NON-self-hosted build has no URL baked in (local dev). */
export { STAGING_API_FALLBACK };

export interface ApiBaseInputs {
  /** `window.__BBS__.selfHosted`, already validated to a boolean. */
  selfHosted: boolean;
  /** `location.origin` when there is a page, else undefined (native). */
  pageOrigin: string | undefined;
  /** `process.env.EXPO_PUBLIC_GAME_URL` as inlined by Expo. */
  buildTimeUrl: string | undefined;
}

export interface ApiBase {
  /** Base for HTTP calls, no trailing slash: `${httpUrl}/trpc`. */
  httpUrl: string;
  /** Base for the live WebSocket: `ws:` for an `http:` page, `wss:` for `https:`. */
  wsUrl: string;
}

export function resolveApiBase(inputs: ApiBaseInputs): ApiBase {
  let httpUrl: string;
  if (inputs.selfHosted) {
    const origin = inputs.pageOrigin;
    if (!origin || !/^https?:\/\//.test(origin)) {
      throw new Error(
        "Self-hosted mode needs a page served over http(s) to find its API; " +
          `the page origin is ${JSON.stringify(origin ?? null)}.`
      );
    }
    httpUrl = origin;
  } else {
    httpUrl = inputs.buildTimeUrl ?? STAGING_API_FALLBACK;
  }
  // http → ws, https → wss: the scheme of the socket follows the scheme of
  // the API (and, self-hosted, of the page — a browser refuses ws: from an
  // https: page).
  return { httpUrl, wsUrl: httpUrl.replace(/^http/, "ws") };
}

/** The page's origin, or undefined where there is no page (native, tests). */
export function currentPageOrigin(): string | undefined {
  const loc = (globalThis as { location?: { origin?: unknown } }).location;
  return typeof loc?.origin === "string" ? loc.origin : undefined;
}
