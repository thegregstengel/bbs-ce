/**
 * Typed tRPC client against the BBS2 pg backend — AppRouter's type flows
 * from apps/game as a type-only import (zero server code in the bundle).
 * Queries/mutations ride HTTP with the Firebase ID token header; live
 * subscriptions (S2 leg 4) ride a lazy WebSocket that authenticates via
 * connectionParams (WS can't set headers in browsers). The platform-flag
 * router in backend.ts decides whether a galaxy speaks tRPC or legacy
 * callables.
 */
import { createTRPCClient, createWSClient, httpBatchLink, splitLink, wsLink, type TRPCLink } from "@trpc/client";
import type { AppRouter } from "@bbs/game";
import { Platform } from "react-native";
import Constants from "expo-constants";
import { CLIENT_CONNECTION_PARAM, CLIENT_HEADER, formatClientHeader } from "@bbs/domain";
import { isSelfHosted } from "../config/runtimeConfig";
import { currentPageOrigin, resolveApiBase } from "./apiBase";
// Tokens come from the auth facade, not from Firebase directly: on native it
// is Firebase loaded eagerly as before; on web it loads Firebase behind a
// dynamic import and both token calls below wait for it (services/auth).
import { authFacade } from "./auth";
import { createRefusedCallLink, dropLiveConnection } from "./refusedCalls";

/**
 * Client identity (#497): `<platform>/<version>/<buildSha>` on every request
 * (HTTP header + WS connectionParam) so the server can attribute a game_log
 * row to a build. Attribution only — the server never rejects on it, and
 * builds before 2.11 simply don't send it. The sha is inlined at bundle time:
 * deploy.yml sets EXPO_PUBLIC_BUILD_SHA for the web export; EAS builds carry
 * it through app.config.ts `extra.buildSha`.
 */
const CLIENT_ID = formatClientHeader({
  platform: Platform.OS,
  version: Constants.expoConfig?.version,
  buildSha:
    process.env.EXPO_PUBLIC_BUILD_SHA ||
    (typeof Constants.expoConfig?.extra?.buildSha === "string" ? Constants.expoConfig.extra.buildSha : undefined),
});

/**
 * Mutation → header sync. Every game action already returns fresh player
 * state, but the profile context can't see other modules' responses — so
 * this link marks the profile dirty after ANY successful pg mutation and
 * the context does one debounced refetch. One copy at the transport: every
 * action (move, trade, combat, …) triggers it, including actions added
 * later, with no per-call-site wiring. The WS stream stays the push path;
 * this is the action-driven pull.
 */
let profileDirtyListener: (() => void) | null = null;
export function setProfileDirtyListener(fn: (() => void) | null): void {
  profileDirtyListener = fn;
}

// Minimal pass-through observable — @trpc/client doesn't export its
// observable helper and pulling in @trpc/server for one wrapper isn't
// worth it. The chain only needs subscribe/unsubscribe.
const profileDirtyLink: TRPCLink<AppRouter> = () => {
  return (({ next, op }: { next: (op: unknown) => { subscribe: (o: unknown) => { unsubscribe: () => void } }; op: { type: string; path?: string } }) => ({
    subscribe(observer: { next: (v: unknown) => void; error: (e: unknown) => void; complete: () => void }) {
      return next(op).subscribe({
        next(value: unknown) {
          observer.next(value);
          // The panel-layout write (3.0 E8) is account cosmetics — it changes
          // nothing the header shows, and it fires on every fold, so it is the
          // one mutation that must NOT cost a profile refetch.
          if (op.type === "mutation" && op.path !== "player.setUiLayout") profileDirtyListener?.();
        },
        error(err: unknown) {
          observer.error(err);
        },
        complete() {
          observer.complete();
        },
      });
    },
  })) as never;
};

// Hosted and Android: the URL baked in at bundle time, else official staging
// (what a bare `expo start` relies on) — unchanged. Self-hosted: the page's
// own origin and nothing else. The rule and its reasons live in apiBase.ts.
// `process.env.EXPO_PUBLIC_GAME_URL` must stay a static member access here:
// Expo inlines it at bundle time and only in that form.
const API_BASE = resolveApiBase({
  selfHosted: isSelfHosted(),
  pageOrigin: currentPageOrigin(),
  buildTimeUrl: process.env.EXPO_PUBLIC_GAME_URL,
});

const wsClient = createWSClient({
  url: `${API_BASE.wsUrl}/trpc`,
  // No socket until the first subscription; close 30s after the last one ends.
  lazy: { enabled: true, closeMs: 30_000 },
  connectionParams: async () => {
    const token = await authFacade.getIdToken();
    // WS can't set headers in browsers — the server synthesizes the same
    // header bag from these params (auth.ts createContext).
    const appCheck = await authFacade.getAppCheckToken();
    return {
      ...(token ? { token } : {}),
      ...(appCheck ? { appCheck } : {}),
      [CLIENT_CONNECTION_PARAM]: CLIENT_ID,
    };
  },
});

/**
 * LOCAL MODE ONLY (a self-hosted BBS with built-in accounts): what to do when
 * the server refuses a call because the account's token was cut — refresh
 * once through the facade, resend once, or end up signed out
 * (refusedCalls.ts has the whole argument). In Firebase mode — every hosted
 * and every Android build — this is `null`, the spread below adds nothing,
 * and the link chain is the two links it has always been.
 */
let localSessionChanges = 0;
const localRefusedCallLink: TRPCLink<AppRouter> | null =
  authFacade.mode === "local"
    ? (createRefusedCallLink({
        // Counts sign-ins and sign-outs: a live connection opened before the
        // last one is not reused by a subscription that starts after it.
        sessionKey: () => localSessionChanges,
        getIdToken: (forceRefresh) => (forceRefresh === undefined ? authFacade.getIdToken() : authFacade.getIdToken(forceRefresh)),
        // A WebSocket is authenticated once, at connect: a new token needs a
        // new connection, and its connectionParams above ask the facade again.
        resetStream: () => dropLiveConnection(wsClient),
      }) as unknown as TRPCLink<AppRouter>)
    : null;

if (localRefusedCallLink) {
  authFacade.onChange((user) => {
    localSessionChanges += 1;
    // Immediately sever an open authenticated WebSocket when the user signs
    // out (from this tab or cross-tab from the admin console) rather than
    // waiting for lazy.closeMs or the next subscription.
    if (!user) void dropLiveConnection(wsClient).catch(() => {});
  });
}

export const trpc = createTRPCClient<AppRouter>({
  links: [
    profileDirtyLink,
    ...(localRefusedCallLink ? [localRefusedCallLink] : []),
    splitLink({
      condition: (op) => op.type === "subscription",
      true: wsLink({ client: wsClient }),
      false: httpBatchLink({
        url: `${API_BASE.httpUrl}/trpc`,
        // Batched queries default to GET with inputs in the URL; a composite
        // screen load (3 queries × concurrent effects) blows the URL limit
        // and 414s. POST carries the batch in the body — no ceiling.
        methodOverride: "POST",
        async headers() {
          const token = await authFacade.getIdToken();
          const appCheck = await authFacade.getAppCheckToken();
          return {
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...(appCheck ? { "x-firebase-appcheck": appCheck } : {}),
            [CLIENT_HEADER]: CLIENT_ID,
          };
        },
      }),
    }),
  ],
});
