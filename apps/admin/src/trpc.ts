/**
 * Typed tRPC client — AppRouter's type flows from apps/game (type-only
 * import, zero server runtime in the bundle). Every call carries the
 * signed-in account's token from the auth facade — a Firebase ID token or a
 * built-in account's access token; the game's auth middleware + admin_users
 * gate do the rest.
 *
 * An App Check token rides along in Firebase mode only. Built-in accounts
 * have none, and the facade is not even asked.
 */
import { createTRPCReact } from "@trpc/react-query";
import { httpBatchLink } from "@trpc/client";
import type { AppRouter } from "@bbs/game";
import type { ConsoleAuth } from "./auth/types.js";
import { createReauthFetch } from "./auth/reauth.js";

export const trpc = createTRPCReact<AppRouter>();

export interface ClientOptions {
  /** The game API's base URL, no trailing slash (settings.ts decides it). */
  apiUrl: string;
  auth: ConsoleAuth;
}

/** The headers of one request. Exported for the test. */
export async function requestHeaders(auth: ConsoleAuth): Promise<Record<string, string>> {
  const [token, appCheck] = await Promise.all([
    auth.getIdToken(),
    auth.mode === "firebase" ? auth.getAppCheckToken() : null,
  ]);
  return {
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(appCheck ? { "x-firebase-appcheck": appCheck } : {}),
  };
}

type BatchFetch = NonNullable<Parameters<typeof httpBatchLink>[0]["fetch"]>;
const browserFetch: BatchFetch = (input, init) => globalThis.fetch(input, init as RequestInit);

export function createClient({ apiUrl, auth }: ClientOptions) {
  return trpc.createClient({
    links: [
      httpBatchLink({
        url: `${apiUrl}/trpc`,
        headers: () => requestHeaders(auth),
        // Local mode: a refused token is refreshed once (auth/reauth.ts).
        ...(auth.mode === "local" ? { fetch: createReauthFetch(auth, browserFetch) } : {}),
      }),
    ],
  });
}
