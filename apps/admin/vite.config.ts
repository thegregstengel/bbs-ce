/**
 * The console builds two ways from one source tree.
 *
 * HOSTED (the default, and what CI's Dockerfile build does): exactly as
 * before — `index.html` loads `src/main.tsx`, the page is served at `/`, the
 * API URL and the environment come from `VITE_GAME_URL` / `VITE_ENV`.
 *
 * SELF-HOSTED (`VITE_SELF_HOSTED=1`, for the self-contained image — plan
 * §5.3): three differences, all made here so the hosted build cannot pick
 * them up by accident:
 *   1. the entry is `src/main.selfhost.tsx`, which does NOT import
 *      `src/hosted/official.ts` — so the official Firebase configs, reCAPTCHA
 *      keys and API hostnames are not in the bundle at all;
 *   2. `<script src="/bbs-config.js"></script>` is put first in <head>, so
 *      the server's settings (`window.__BBS__`) are in place before the
 *      bundle — a deferred module script — runs. The hosted index.html must
 *      never carry this tag: nginx would answer it with the SPA shell;
 *   3. the base path defaults to `/admin/`.
 *
 * `VITE_BASE` overrides the base path for either flavour.
 * `test/bundles.test.ts` builds both and holds all of the above.
 */
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const selfHosted = process.env.VITE_SELF_HOSTED === "1";
const base = process.env.VITE_BASE ?? (selfHosted ? "/admin/" : "/");
if (!base.startsWith("/") || !base.endsWith("/")) {
  throw new Error(`VITE_BASE must start and end with "/" (got ${JSON.stringify(base)})`);
}

const RUNTIME_CONFIG_SRC = "/bbs-config.js";
const HOSTED_ENTRY = "/src/main.tsx";
const SELF_HOST_ENTRY = "/src/main.selfhost.tsx";

function selfHostedIndex(): Plugin[] {
  return [
    {
      name: "bbs-selfhost-entry",
      transformIndexHtml: {
        order: "pre",
        handler(html) {
          if (!html.includes(`src="${HOSTED_ENTRY}"`)) {
            throw new Error(`index.html no longer loads ${HOSTED_ENTRY}; the self-hosted entry swap needs updating`);
          }
          return html.replace(`src="${HOSTED_ENTRY}"`, `src="${SELF_HOST_ENTRY}"`);
        },
      },
    },
    {
      name: "bbs-selfhost-runtime-config",
      transformIndexHtml: {
        // After bundling, so Vite does not treat the tag as an asset and put
        // the base path in front of it: the game serves the file at the
        // ROOT of the origin, for both browser apps.
        order: "post",
        handler() {
          return [{ tag: "script", attrs: { src: RUNTIME_CONFIG_SRC }, injectTo: "head-prepend" }];
        },
      },
    },
  ];
}

export default defineConfig({
  base,
  plugins: [react(), ...(selfHosted ? selfHostedIndex() : [])],
  resolve: {
    alias: {
      // The built-in-accounts code is the web client's, used in place (see
      // src/auth/local.ts for why, and for the list of files).
      "@web-client": fileURLToPath(new URL("../mobile", import.meta.url)),
    },
  },
  server: { port: 5180 },
});
