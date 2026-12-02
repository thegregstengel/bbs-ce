/**
 * The application tRPC router. Domain routers (nav, trade, combat, …) mount
 * here as S1 ports them. Stage 0 ships `ping` (public liveness) and
 * `authedPing` (the M0 milestone — requires a verified Firebase user once
 * S0.5 lands the auth middleware).
 */
import { router, publicProcedure, authedProcedure, pingInput, pingOutput } from "@bbs/contracts";
import { accountRouter } from "./routers/account.js";
import { authRouter } from "./routers/auth.js";
import { playerRouter } from "./routers/player.js";
import { navRouter } from "./routers/nav.js";
import { tradeRouter } from "./routers/trade.js";
import { shipRouter } from "./routers/ship.js";
import { combatRouter } from "./routers/combat.js";
import { mercsRouter } from "./routers/mercs.js";
import { npcRouter } from "./routers/npc.js";
import { corpsRouter } from "./routers/corps.js";
import { ordnanceRouter } from "./routers/ordnance.js";
import { limpetsRouter } from "./routers/limpets.js";
import { intelRouter } from "./routers/intel.js";
import { captureRouter } from "./routers/capture.js";
import { bountyRouter } from "./routers/bounty.js";
import { fleetRouter } from "./routers/fleet.js";
import { planetsRouter } from "./routers/planets.js";
import { starbaseRouter } from "./routers/starbase.js";
import { seasonsRouter } from "./routers/seasons.js";
import { itemsRouter } from "./routers/items.js";
import { smugglingRouter } from "./routers/smuggling.js";
import { luxuryRouter } from "./routers/luxury.js";
import { adminRouter } from "./routers/admin.js";
import { factionsRouter } from "./routers/factions.js";
import { screensRouter } from "./routers/screens.js";
import { eventsRouter } from "./routers/events.js";
import { diplomacyRouter } from "./routers/diplomacy.js";
import { portServicesRouter } from "./routers/portServices.js";
import { navExtrasRouter } from "./routers/navExtras.js";
import { utilitiesRouter } from "./routers/utilities.js";
import { tradingPostsRouter } from "./routers/tradingPosts.js";
import { bankRouter } from "./routers/bank.js";
import { liveRouter } from "./routers/live.js";
import { feedRouter } from "./routers/feed.js";
import { feedbackRouter, mailRouter } from "./routers/comms.js";
import { commsRouter } from "./routers/commsHub.js";
import { chatRouter } from "./routers/chat.js";
import { hailsRouter } from "./routers/hails.js";
import { goalsRouter, streaksRouter } from "./routers/goals.js";
import { progressionRouter } from "./routers/progression.js";
import { setupRouter, siteRouter } from "./routers/setup.js";

export const appRouter = router({
  account: accountRouter,
  // Built-in accounts (AUTH_MODE=local). On the hosted game only `auth.methods` answers.
  auth: authRouter,
  // A self-hosted BBS (SELF_HOSTED=1): claiming it, and what it says about
  // itself. On the hosted game `setup.*` answers NOT_FOUND and `site.info` a constant.
  setup: setupRouter,
  site: siteRouter,
  player: playerRouter,
  nav: navRouter,
  trade: tradeRouter,
  ship: shipRouter,
  combat: combatRouter,
  mercs: mercsRouter,
  npc: npcRouter,
  corps: corpsRouter,
  ordnance: ordnanceRouter,
  limpets: limpetsRouter,
  intel: intelRouter,
  capture: captureRouter,
  bounty: bountyRouter,
  fleet: fleetRouter,
  planets: planetsRouter,
  starbase: starbaseRouter,
  season: seasonsRouter,
  items: itemsRouter,
  smuggling: smugglingRouter,
  luxury: luxuryRouter,
  admin: adminRouter,
  feed: feedRouter,
  comms: commsRouter,
  chat: chatRouter,
  hails: hailsRouter,
  feedback: feedbackRouter,
  mail: mailRouter,
  goals: goalsRouter,
  streaks: streaksRouter,
  progression: progressionRouter,
  factions: factionsRouter,
  screens: screensRouter,
  events: eventsRouter,
  diplomacy: diplomacyRouter,
  portServices: portServicesRouter,
  navExtras: navExtrasRouter,
  utilities: utilitiesRouter,
  tradingPosts: tradingPostsRouter,
  bank: bankRouter,
  live: liveRouter,

  /**
   * Unauthenticated liveness. The ONLY caller is the deploy workflow's smoke
   * step (`GET /trpc/ping?input=%7B%7D`, grepped for `"ok":true`) — no client
   * has ever used it.
   *
   * Security review (2026-08-04): it is the one procedure reachable with no
   * credential at all, so it is kept as close to a constant as a tRPC
   * procedure gets — no DB, no clock-dependent branching, and NO echo. The
   * input schema still accepts `echo` so any existing caller keeps parsing,
   * but nothing an anonymous caller sends is reflected back: an
   * unauthenticated reflector is a gadget we get nothing for. Its own
   * rate-limit bucket (see ratelimit.ts) caps it at 30/min per client IP,
   * which the once-per-deploy smoke test never approaches.
   */
  ping: publicProcedure
    .input(pingInput)
    .output(pingOutput)
    .query(() => ({
      ok: true as const,
      uid: "anonymous",
      serverTime: new Date().toISOString(),
    })),

  authedPing: authedProcedure
    .input(pingInput)
    .output(pingOutput)
    .query(({ ctx, input }) => ({
      ok: true as const,
      uid: ctx.auth.uid as string,
      ...(input.echo !== undefined ? { echo: input.echo } : {}),
      serverTime: new Date().toISOString(),
    })),
});

/** The end-to-end type every client consumes. */
export type AppRouter = typeof appRouter;
