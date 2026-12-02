/**
 * The two PUBLIC questions a self-hosted BBS's page asks its own server
 * before anyone is signed in: `site.info` (what this BBS is called) and
 * `setup.status` (is it set up yet).
 *
 * WHY THIS IS NOT `services/trpc.ts`. The app's API transport takes its token
 * from the auth facade and batches calls; these two are asked on the sign-in
 * screen, where there is no token, and must not wait on one. They are plain
 * same-origin GETs in tRPC's unbatched shape:
 *
 *   GET <origin>/trpc/site.info   →  { result: { data } }
 *
 * ALWAYS the page's own origin (the same rule as the account calls in
 * auth/localWebAuth.ts): a self-hosted page never asks another host what it
 * is. Only ever called when `isSelfHosted()` — the hosted web build and the
 * Android app never load a byte from here.
 *
 * No credentials are sent and none are needed: both procedures are public
 * and answer nothing secret.
 */
import { currentPageOrigin, resolveApiBase } from "./apiBase";

/** The slice of `fetch` used here, so a test can stand in for it. */
export type PublicFetch = (
  url: string,
  init: { method: "GET"; credentials: "omit" },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** The server answered, and its answer is "there is no such procedure here" (HTTP 404). */
export class NoSuchProcedureError extends Error {}

/**
 * One public query. Resolves with the procedure's data; rejects on any
 * failure — with `NoSuchProcedureError` when the server said 404, which a
 * caller may want to tell apart from "could not be asked".
 */
export async function publicQuery(procedure: string, fetchImpl?: PublicFetch): Promise<unknown> {
  const doFetch = fetchImpl ?? (globalThis.fetch as unknown as PublicFetch | undefined);
  if (!doFetch) throw new Error("fetch is not available");
  const base = resolveApiBase({ selfHosted: true, pageOrigin: currentPageOrigin(), buildTimeUrl: undefined }).httpUrl;
  const response = await doFetch(`${base}/trpc/${procedure}`, { method: "GET", credentials: "omit" });
  if (response.status === 404) throw new NoSuchProcedureError(`${procedure} does not exist on this server`);
  const body = (await response.json()) as { result?: { data?: unknown } } | null;
  if (!response.ok || typeof body !== "object" || body === null || typeof body.result !== "object" || body.result === null) {
    throw new Error(`${procedure} did not answer`);
  }
  return body.result.data;
}
