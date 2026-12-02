/**
 * A refused token in local mode (auth/reauth.ts): refresh once, send the
 * request once more — and never a storm.
 */
import { describe, expect, it, vi } from "vitest";
import { createReauthFetch } from "../auth/reauth.js";

type Init = { headers?: Record<string, string>; method?: string; body?: string };

/** An API that accepts exactly one token. */
function api(valid: () => string | null) {
  const requests: { url: string; authorization: string | null }[] = [];
  const fetch = vi.fn(async (url: string, init?: Init) => {
    const authorization = new Headers(init?.headers).get("authorization");
    requests.push({ url, authorization });
    const token = valid();
    return { status: token !== null && authorization === `Bearer ${token}` ? 200 : 401 };
  });
  return { fetch, requests };
}

function facade(initial: string | null) {
  const state = { token: initial, next: null as string | null, forced: 0, fail: false };
  return {
    state,
    getIdToken: vi.fn(async (forceRefresh?: boolean) => {
      if (forceRefresh) {
        state.forced += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (state.fail) throw new Error("offline");
        state.token = state.next;
      }
      return state.token;
    }),
  };
}

const bearer = (token: string): Init => ({ headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });

describe("createReauthFetch", () => {
  it("an accepted request is passed straight through", async () => {
    const auth = facade("t1");
    const { fetch, requests } = api(() => "t1");
    const response = await createReauthFetch(auth, fetch)("/trpc/x", bearer("t1"));
    expect(response.status).toBe(200);
    expect(requests).toHaveLength(1);
    expect(auth.getIdToken).not.toHaveBeenCalled();
  });

  it("a 401 forces one refresh and sends the request again with the new token, other headers kept", async () => {
    const auth = facade("t1");
    auth.state.next = "t2";
    const { fetch, requests } = api(() => "t2");
    const response = await createReauthFetch(auth, fetch)("/trpc/x", bearer("t1"));
    expect(response.status).toBe(200);
    expect(auth.state.forced).toBe(1);
    expect(requests.map((r) => r.authorization)).toEqual(["Bearer t1", "Bearer t2"]);
    expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).get("content-type")).toBe("application/json");
  });

  it("the refresh is refused too (signed out): the 401 stands and nothing is sent again", async () => {
    const auth = facade("t1");
    auth.state.next = null;
    const { fetch, requests } = api(() => null);
    const response = await createReauthFetch(auth, fetch)("/trpc/x", bearer("t1"));
    expect(response.status).toBe(401);
    expect(requests).toHaveLength(1);
  });

  it("a page of requests refused together share ONE refresh", async () => {
    const auth = facade("t1");
    auth.state.next = "t2";
    const { fetch, requests } = api(() => "t2");
    const withReauth = createReauthFetch(auth, fetch);
    const responses = await Promise.all(["a", "b", "c", "d", "e"].map((p) => withReauth(`/trpc/${p}`, bearer("t1"))));
    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(auth.state.forced).toBe(1);
    expect(requests).toHaveLength(10);
  });

  it("a request still refused right after a refresh does not ask for another one", async () => {
    let clock = 1_000_000;
    const auth = facade("t1");
    auth.state.next = "t2";
    // The server accepts nothing: e.g. the account is not allowed in at all.
    const { fetch, requests } = api(() => null);
    const withReauth = createReauthFetch(auth, fetch, () => clock);

    expect((await withReauth("/trpc/a", bearer("t1"))).status).toBe(401); // refresh → t2, retried, refused
    expect(auth.state.forced).toBe(1);
    clock += 1_000;
    expect((await withReauth("/trpc/b", bearer("t2"))).status).toBe(401); // moments later: no new refresh, no resend
    expect(auth.state.forced).toBe(1);
    expect(requests).toHaveLength(3);

    clock += 10_000;
    auth.state.next = "t3";
    await withReauth("/trpc/c", bearer("t2")); // later on, one more try is fair
    expect(auth.state.forced).toBe(2);
  });

  it("signed out: every further 401 costs no token request at all", async () => {
    const auth = facade(null);
    const { fetch } = api(() => "t9");
    const withReauth = createReauthFetch(auth, fetch);
    await Promise.all([withReauth("/trpc/a", {}), withReauth("/trpc/b", {}), withReauth("/trpc/c", {})]);
    expect(auth.state.forced).toBe(1); // one look, answered null from memory by the facade
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("could not ask for a token (offline): the 401 is returned, no throw", async () => {
    const auth = facade("t1");
    auth.state.fail = true;
    const { fetch } = api(() => "t2");
    const response = await createReauthFetch(auth, fetch)("/trpc/x", bearer("t1"));
    expect(response.status).toBe(401);
  });

  it("statuses other than 401 are never retried", async () => {
    const auth = facade("t1");
    const fetch = vi.fn(async () => ({ status: 403 }));
    await createReauthFetch(auth, fetch)("/trpc/x", bearer("t1"));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(auth.getIdToken).not.toHaveBeenCalled();
  });
});
