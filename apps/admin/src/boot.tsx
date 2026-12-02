/**
 * Start the console. Called by exactly one of the two entries:
 *
 *   main.tsx            the hosted build — passes the official defaults and
 *                       the Firebase SDK it imported statically;
 *   main.selfhost.tsx   the self-contained image's build — passes neither;
 *                       Firebase is a dynamic import, used only when the
 *                       server says it runs Firebase accounts.
 *
 * Everything else is the same code for both.
 */
import React from "react";
import { createRoot } from "react-dom/client";
import { MutationCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getRuntimeSettings } from "@web-client/config/runtimeConfig";
import { reportMutationError } from "./toast.js";
import { App } from "./App.js";
import { ConsoleProvider, selfHostPagesFor, type SelfHostPages } from "./console.js";
import { createClient, trpc } from "./trpc.js";
import { createConsoleAuth, type FirebaseLoader } from "./auth/index.js";
import { resolveConsoleSettings, type BuildInputs, type ConsoleSettings } from "./settings.js";
import "./styles.css";

export interface StartOptions {
  build: BuildInputs;
  /** How this build gets the Firebase implementation (auth/firebaseSdk.ts). */
  loadFirebase: FirebaseLoader;
  /** The setup wizard and the Site page — given by the self-hosted entry only. */
  selfHost?: SelfHostPages;
}

export function start({ build, loadFirebase, selfHost }: StartOptions): void {
  const root = createRoot(document.getElementById("root")!);

  let settings: ConsoleSettings;
  try {
    settings = resolveConsoleSettings({
      runtime: getRuntimeSettings(),
      runtimePresent: (globalThis as { __BBS__?: unknown }).__BBS__ !== undefined,
      build,
      pageOrigin: window.location.origin,
    });
  } catch (error) {
    root.render(
      <div className="login-wall">
        <h1>CONSOLE</h1>
        <p className="error">{error instanceof Error ? error.message : String(error)}</p>
      </div>
    );
    return;
  }

  const auth = createConsoleAuth(settings, loadFirebase);

  // Every page fires mutations with `onSuccess` only; the ONE place a refused
  // call (FORBIDDEN from a role gate, a name-typed confirm mismatch, a 5xx)
  // becomes visible is this cache-level hook → the toast in App.tsx.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } },
    mutationCache: new MutationCache({ onError: (error) => reportMutationError(error) }),
  });
  const trpcClient = createClient({ apiUrl: settings.apiUrl, auth });

  root.render(
    <React.StrictMode>
      <ConsoleProvider value={{ auth, settings, selfHost: selfHostPagesFor(settings, selfHost) }}>
        <trpc.Provider client={trpcClient} queryClient={queryClient}>
          <QueryClientProvider client={queryClient}>
            <App />
          </QueryClientProvider>
        </trpc.Provider>
      </ConsoleProvider>
    </React.StrictMode>
  );
}
