/**
 * The pages only a self-hosted console has: the setup wizard (behind the
 * gate) and the Site page. Imported by `main.selfhost.tsx` and by nothing
 * else, so the hosted bundle carries none of it — no wizard, no Site page,
 * and no `setup.*` call (`src/__tests__/boundaries.test.ts` and
 * `test/bundles.test.ts` hold that).
 */
import type { SelfHostPages } from "../console.js";
import { Site } from "../pages/Site.js";
import { SetupGate } from "./SetupGate.js";
import "./setup.css";

export const SELF_HOST_PAGES: SelfHostPages = { Gate: SetupGate, SitePage: Site };
