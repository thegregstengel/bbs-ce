/**
 * What to do when the API answers 401 in local mode.
 *
 * A built-in account's access token can be refused before it expires: the
 * password was changed, an admin signed the account out or disabled it
 * (plan §10.2, from M4). The right response is "refresh once; if that is
 * refused too, you are signed out" — and the facade already does the second
 * half (a refused refresh clears the session and the sign-in wall appears).
 *
 * This is the first half, as a `fetch` for the tRPC link: a 401 asks the
 * facade for a fresh token and sends the request ONE more time.
 *
 * No storm, by construction:
 *   - a page of queries that all get 401 share one refresh (single flight);
 *   - a request sent AFTER the last refresh finished and still refused does
 *     not ask for another within the same few seconds — it is retried with
 *     the token in hand, once, and then fails;
 *   - once signed out, `getIdToken(true)` answers null without a request.
 *
 * A retried call cannot double-apply a mutation: 401 means it never ran.
 * Firebase mode does not use this — the hosted console's transport is as it
 * was.
 */
import type { ConsoleAuth } from "./types.js";

/** Any `fetch`-shaped function: what matters here is the status and the request's headers. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type FetchLike = (input: any, init?: any) => Promise<unknown>;

/** A forced refresh this recent is trusted rather than repeated. */
const REAUTH_SPACING_MS = 5_000;

export function createReauthFetch<F extends FetchLike>(
  auth: Pick<ConsoleAuth, "getIdToken">,
  doFetch: F,
  now: () => number = Date.now,
): F {
  let inFlight: Promise<string | null> | null = null;
  let lastFinishedAt = Number.NEGATIVE_INFINITY;

  function freshToken(requestSentAt: number): Promise<string | null> {
    // The token was already renewed after this request went out (another
    // request's 401 got there first), or only moments ago: use what is there.
    if (lastFinishedAt >= requestSentAt || now() - lastFinishedAt < REAUTH_SPACING_MS) {
      return auth.getIdToken();
    }
    if (!inFlight) {
      inFlight = auth.getIdToken(true).finally(() => {
        lastFinishedAt = now();
        inFlight = null;
      });
    }
    return inFlight;
  }

  const withReauth: FetchLike = async (input, init) => {
    const sentAt = now();
    const response = await doFetch(input, init);
    if ((response as { status?: number } | null)?.status !== 401) return response;

    let token: string | null;
    try {
      token = await freshToken(sentAt);
    } catch {
      // Could not ask for a new token (offline): the 401 stands.
      return response;
    }
    if (!token) return response; // signed out — the wall is on its way

    const headers = new Headers((init as { headers?: HeadersInit } | undefined)?.headers);
    // The same token that was just refused would be refused again.
    if (headers.get("authorization") === `Bearer ${token}`) return response;
    headers.set("authorization", `Bearer ${token}`);
    return doFetch(input, { ...init, headers: Object.fromEntries(headers.entries()) });
  };
  return withReauth as F;
}
