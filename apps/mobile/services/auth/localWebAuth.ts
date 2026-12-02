/**
 * Built-in accounts, wired to the real page: the `auth.*` calls go to the
 * page's own origin, and the cookie lock uses the browser's own pieces.
 *
 * Kept apart from `localAuth.ts` (the logic, which takes these as
 * parameters and is tested without a browser) and from `index.web.ts` (the
 * one place a mode is chosen).
 *
 * The API base is resolved when a call is made, not here: with no usable
 * page origin `resolveApiBase` throws, and that must surface as "could not
 * reach the server" on the sign-in screen, not as a blank page at load.
 */
import { currentPageOrigin, resolveApiBase } from "../apiBase";
import { browserCrossTabEnvironment, createCrossTab } from "./crossTab";
import { createLocalAuth } from "./localAuth";
import { createLocalAuthApi, type LocalAuthApi } from "./localAuthApi";
import { clearSessionEndedNotice, noteSessionEnded } from "./sessionEndedNotice";
import type { AuthFacade } from "./types";

let api: LocalAuthApi | null = null;

/**
 * The `auth.*` calls for this page. The sign-up screen reads `auth.methods`
 * through it (what the server allows: sign-up open or not, name and password
 * lengths).
 */
export function localAuthApi(): LocalAuthApi {
  if (!api) {
    api = createLocalAuthApi({
      // ALWAYS the page's own origin, whatever else the settings say. The
      // refresh cookie is same-origin by design, and a login name and
      // password must never be sent to a host the page was not served from —
      // in particular not to a URL baked into the bundle or the official
      // staging fallback. (No client-identity header: the server files a
      // session under the browser family it reads from the User-Agent.)
      baseUrl: () =>
        resolveApiBase({ selfHosted: true, pageOrigin: currentPageOrigin(), buildTimeUrl: undefined }).httpUrl,
    });
  }
  return api;
}

export function createLocalWebAuth(): AuthFacade {
  const facade = createLocalAuth({
    api: localAuthApi(),
    crossTab: createCrossTab(browserCrossTabEnvironment()),
    // The server ended a session this page held: the sign-in screen says so
    // (sessionEndedNotice.ts). A disabled account is `FORBIDDEN` with the
    // server's own sentence, which is worth repeating; any other refusal is
    // the generic "your session has ended", which the notice already says.
    onSessionEnded: (error) => noteSessionEnded(error.kind === "forbidden" ? error.message : null),
  });
  // Whoever signs in — here, or in another tab this one follows — the notice
  // is about a session that is no longer the story.
  facade.onChange((user) => {
    if (user) clearSessionEndedNotice();
  });
  return facade;
}
