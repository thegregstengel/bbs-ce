/**
 * The SELF-HOSTED entry — the console inside the self-contained image,
 * served under `/admin/` on the game's own origin (`VITE_SELF_HOSTED=1`
 * swaps this in for main.tsx; see vite.config.ts).
 *
 * It must NOT import `hosted/official.ts`, directly or through anything
 * else: that is what keeps the official Firebase configs, reCAPTCHA keys and
 * API hostnames out of this bundle (plan §5.3). No build-time URL or
 * environment is read either — where the API is and how accounts work come
 * from the server, in `/bbs-config.js`.
 *
 * Firebase is a dynamic import: with built-in accounts it is never executed
 * and the chunk is never fetched. It is here for a BBS that brought its own
 * Firebase project (plan §4.3), whose config arrives in `/bbs-config.js`.
 */
import { start } from "./boot.js";
import { loadFirebaseSdk } from "./hosted/firebaseLoader.js";
import { SELF_HOST_PAGES } from "./setup/index.js";

start({
  build: { selfHostBuild: true, env: undefined, gameUrl: undefined, official: null },
  loadFirebase: loadFirebaseSdk,
  // The setup wizard and the Site page exist in this build only.
  selfHost: SELF_HOST_PAGES,
});
