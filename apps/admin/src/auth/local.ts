/**
 * Built-in accounts for the console (login name + password, plan §4.2) —
 * the web client's implementation, wired to this page.
 *
 * WHY THE WEB CLIENT'S CODE AND NOT A COPY. On a self-hosted BBS the console
 * (`/admin/`) and the game client (`/`) are one origin, so they share ONE
 * refresh cookie (`bbs_refresh`). The server rotates that token on every
 * refresh and ends the session if an old one is used twice. A console tab and
 * a game tab that refreshed at the same moment would therefore sign each
 * other out — unless both take the same lock, under the same name, with the
 * same fallback. The only way to be sure of "the same" is to run the same
 * code: the lock (`crossTab.ts` — Web Locks name `bbs-auth-cookie`, storage
 * lease `bbs.auth.lease`), the session logic (`localAuth.ts`) and the wire
 * (`localAuthApi.ts`) are imported from `apps/mobile` as they stand. They
 * import neither React Native nor the client's API transport.
 *
 * The files used from `apps/mobile` (alias `@web-client`, vite.config.ts):
 *   services/auth/crossTab.ts, localAuth.ts, localAuthApi.ts, types.ts
 *   config/runtimeConfig.ts          (settings.ts, boot.tsx)
 *   src/utils/plainHttpWarning.ts    (LoginWall.tsx)
 * `apps/admin/Dockerfile` copies exactly these into the hosted image's build
 * stage; `src/__tests__/boundaries.test.ts` fails if the console starts
 * importing a file that is not copied.
 *
 * What is NOT reused is `localWebAuth.ts`, the web client's own wiring: it
 * resolves the API base through `services/apiBase.ts`, which carries the
 * official staging URL as its hosted fallback — a string a self-hosted
 * console bundle must not contain. The wiring is the dozen lines below.
 *
 * Other tabs: signing out here signs the game tab out, and the reverse — the
 * shared channel carries the event (never a token) and each tab drops its
 * own access token without another request.
 */
import { browserCrossTabEnvironment, createCrossTab } from "@web-client/services/auth/crossTab";
import { createLocalAuth } from "@web-client/services/auth/localAuth";
import { createLocalAuthApi, type LocalAuthApi } from "@web-client/services/auth/localAuthApi";
import type { ConsoleAuth } from "./types.js";

/** The page's own origin — the only place a login name and password may be sent. */
function pageOrigin(): string {
  const origin = (globalThis as { location?: { origin?: unknown } }).location?.origin;
  if (typeof origin !== "string" || !/^https?:\/\//.test(origin)) {
    // Thrown inside a call: it surfaces as "could not reach the server".
    throw new Error("the console has no http(s) page origin");
  }
  return origin;
}

let api: LocalAuthApi | null = null;

/** The `auth.*` calls for this page: plain same-origin `fetch`, no bearer, never retried. */
export function localAuthApi(): LocalAuthApi {
  if (!api) api = createLocalAuthApi({ baseUrl: pageOrigin });
  return api;
}

export function createLocalConsoleAuth(): ConsoleAuth {
  return createLocalAuth({
    api: localAuthApi(),
    crossTab: createCrossTab(browserCrossTabEnvironment()),
  });
}
