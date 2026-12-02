/**
 * The one place the page's account system is chosen (plan §5.3).
 *
 *  - local — built-in accounts. Returns before anything Firebase is touched:
 *    `loadFirebase` is not called, so in a self-hosted build the Firebase
 *    chunk is never fetched and nothing contacts a Google host.
 *  - firebase — the hosted console, or a BBS with its own Firebase project.
 *    The load starts at once (lazy.ts).
 */
import type { ConsoleFirebaseConfig, ConsoleSettings } from "../settings.js";
import { createLazyConsoleAuth } from "./lazy.js";
import { createLocalConsoleAuth } from "./local.js";
import type { ConsoleAuth } from "./types.js";

export type FirebaseLoader = () => Promise<{ createFirebaseConsoleAuth: (config: ConsoleFirebaseConfig) => ConsoleAuth }>;

export function createConsoleAuth(
  settings: Pick<ConsoleSettings, "authMode" | "firebase">,
  loadFirebase: FirebaseLoader,
  createLocal: () => ConsoleAuth = createLocalConsoleAuth,
): ConsoleAuth {
  if (settings.authMode === "local") return createLocal();

  const config = settings.firebase;
  if (!config) throw new Error("Firebase mode without a Firebase config");
  return createLazyConsoleAuth("firebase", async () => (await loadFirebase()).createFirebaseConsoleAuth(config));
}

export type { ConsoleAuth, ConsoleUser } from "./types.js";
