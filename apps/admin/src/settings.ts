/**
 * What this console page is — decided ONCE, at load, from two sources:
 *
 *   - the runtime settings a self-hosted server puts in `window.__BBS__`
 *     (`/bbs-config.js`, plan §5.1) — parsed by the web client's own module,
 *     so the two browser apps read the object identically;
 *   - what was fixed at build time: `VITE_GAME_URL`, `VITE_ENV`, whether this
 *     is the self-hosted build, and — hosted build only — the official
 *     defaults (`hosted/official.ts`).
 *
 * The hosted console (CI's build, no `__BBS__`): Firebase accounts against
 * the environment's own project, API at `VITE_GAME_URL` — exactly what the
 * code did before this module existed.
 *
 * A self-hosted console: the API is ALWAYS the page's own origin, and the
 * account system is what the server says. If the server said nothing (the
 * settings script did not load) there is no safe guess — a self-hosted build
 * has no official settings to fall back on, by design — so this throws and
 * the page says so instead of signing anyone in anywhere.
 *
 * Pure: every input is a parameter.
 */
import type { RuntimeSettings } from "@web-client/config/runtimeConfig";

/** The fields of a Firebase web config the console uses. */
export interface ConsoleFirebaseOptions {
  apiKey: string;
  authDomain: string;
  projectId: string;
  appId: string;
  messagingSenderId?: string;
}

export interface ConsoleFirebaseConfig {
  options: ConsoleFirebaseOptions;
  /** reCAPTCHA Enterprise site key for App Check; null = App Check is not used. */
  recaptchaSiteKey: string | null;
}

/** What only the hosted build carries (hosted/official.ts). */
export interface OfficialDefaults {
  /** The API a hosted build with no `VITE_GAME_URL` uses (local `vite dev`). */
  apiFallback: string;
  firebase: Record<"staging" | "prod", ConsoleFirebaseConfig>;
}

export interface BuildInputs {
  /** True for the build that goes into the self-contained image. */
  selfHostBuild: boolean;
  /** `import.meta.env.VITE_ENV`. */
  env: string | undefined;
  /** `import.meta.env.VITE_GAME_URL`. */
  gameUrl: string | undefined;
  /** The official defaults — the hosted build's only; null in a self-hosted build. */
  official: OfficialDefaults | null;
}

export interface ConsoleSettings {
  /** The console and the game are one origin (a self-hosted BBS). */
  selfHosted: boolean;
  /** Which account system the server runs. */
  authMode: "firebase" | "local";
  /** Base URL of the game API, no trailing slash: `${apiUrl}/trpc`. */
  apiUrl: string;
  /** The Firebase project to sign in against; null in local mode. */
  firebase: ConsoleFirebaseConfig | null;
  /** Which official environment this is; null on a self-hosted BBS. */
  environment: "prod" | "staging" | null;
  /** The server's version, when it said. */
  version: string | null;
}

/** The page cannot work out where it is or who to sign in with. Shown as it is. */
export class ConsoleSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConsoleSettingsError";
  }
}

export interface ResolveInputs {
  runtime: RuntimeSettings;
  /** Did `window.__BBS__` exist at all? (`runtime` is the defaults when it did not.) */
  runtimePresent: boolean;
  build: BuildInputs;
  /** `location.origin`, or undefined where there is no page. */
  pageOrigin: string | undefined;
}

export function resolveConsoleSettings({ runtime, runtimePresent, build, pageOrigin }: ResolveInputs): ConsoleSettings {
  const selfHosted = build.selfHostBuild || runtime.selfHosted;

  if (build.selfHostBuild && !runtimePresent) {
    throw new ConsoleSettingsError(
      "This console could not read the server's settings (/bbs-config.js did not load), " +
        "so it does not know how accounts work here. Reload the page; if this stays, the server is not answering /bbs-config.js.",
    );
  }

  let apiUrl: string;
  if (selfHosted) {
    // Never a baked-in URL, never the official fallback: an admin's password
    // and every console call go to the server this page came from.
    if (!pageOrigin || !/^https?:\/\//.test(pageOrigin)) {
      throw new ConsoleSettingsError(
        `A self-hosted console needs a page served over http(s) to find its API; the page origin is ${JSON.stringify(pageOrigin ?? null)}.`,
      );
    }
    apiUrl = pageOrigin;
  } else {
    const url = build.gameUrl ?? build.official?.apiFallback;
    if (!url) throw new ConsoleSettingsError("This build has no game API URL (VITE_GAME_URL).");
    apiUrl = url;
  }

  const environment = selfHosted ? null : build.env === "prod" ? "prod" : "staging";

  let firebase: ConsoleFirebaseConfig | null = null;
  if (runtime.authMode === "firebase") {
    if (runtime.firebase) {
      // The sysop's own Firebase project (plan §4.3).
      const { recaptchaSiteKey, ...options } = runtime.firebase;
      firebase = { options, recaptchaSiteKey: recaptchaSiteKey ?? null };
    } else if (build.official) {
      firebase = build.official.firebase[build.env === "prod" ? "prod" : "staging"];
    } else {
      throw new ConsoleSettingsError(
        "This server uses Firebase accounts but sent no Firebase settings in /bbs-config.js, so the console cannot sign anyone in.",
      );
    }
  }

  return { selfHosted, authMode: runtime.authMode, apiUrl, firebase, environment, version: runtime.version };
}
