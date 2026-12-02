/**
 * The built-in-accounts wire (services/auth/localAuthApi.ts): plain fetch
 * calls in tRPC's unbatched shape, same-origin credentials, never a bearer,
 * and failures sorted into "the server said no" vs "could not ask".
 */
import { describe, expect, it, vi } from "vitest";
import { LocalAuthError, createLocalAuthApi, readableMessage, type FetchLike } from "../localAuthApi";

const SESSION = {
  uid: "l_abc",
  loginName: "reynolds",
  accessToken: "access-1",
  accessTokenExpiresAt: "2026-11-13T13:00:00.000Z",
  refreshToken: null,
  refreshTokenExpiresAt: "2027-01-12T12:00:00.000Z",
};

function answer(status: number, body: unknown, headers: Record<string, string> = {}) {
  return {
    status,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

function trpcError(code: string, message: string, httpStatus: number) {
  return answer(httpStatus, { error: { message, code: -32000, data: { code, httpStatus } } });
}

function apiWith(fetch: FetchLike, now = () => Date.parse("2026-11-13T12:00:00.000Z")) {
  return createLocalAuthApi({ baseUrl: () => "http://bbs.lan", fetch, now });
}

describe("the request", () => {
  it("signIn is one POST to /trpc/auth.signIn with a JSON body, same-origin credentials and no Authorization", async () => {
    const fetch = vi.fn<FetchLike>(async () => answer(200, { result: { data: SESSION } }));
    await apiWith(fetch).signIn({ loginName: "reynolds", password: "serenity-valley" });

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("http://bbs.lan/trpc/auth.signIn");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("same-origin");
    expect(JSON.parse(init.body!)).toEqual({ loginName: "reynolds", password: "serenity-valley" });
    expect(Object.keys(init.headers).map((h) => h.toLowerCase())).not.toContain("authorization");
    expect(init.headers["content-type"]).toBe("application/json");
  });

  it("never asks for the body transport — the refresh token stays in the cookie", async () => {
    const fetch = vi.fn<FetchLike>(async () => answer(200, { result: { data: SESSION } }));
    const api = apiWith(fetch);
    await api.signUp({ loginName: "reynolds", password: "serenity-valley" });
    await api.refresh();
    for (const [, init] of fetch.mock.calls) {
      expect(init.body).not.toContain("refreshTransport");
      expect(init.body).not.toContain("refreshToken");
    }
    expect(fetch.mock.calls[1]![0]).toBe("http://bbs.lan/trpc/auth.refresh");
    expect(JSON.parse(fetch.mock.calls[1]![1].body!)).toEqual({});
  });

  it("methods is a GET with no body", async () => {
    const methods = { mode: "local", local: { signUp: true, loginName: { minLength: 3, maxLength: 24 }, password: { minLength: 10, maxLength: 200 }, refreshTransports: ["cookie", "body"] } };
    const fetch = vi.fn<FetchLike>(async () => answer(200, { result: { data: methods } }));
    expect(await apiWith(fetch).methods()).toEqual(methods);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("http://bbs.lan/trpc/auth.methods");
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
  });

  it("a refresh token that somehow came back in the body is dropped, not kept", async () => {
    const fetch: FetchLike = async () => answer(200, { result: { data: { ...SESSION, refreshToken: "should-never-be-held" } } });
    const { session } = await apiWith(fetch).signIn({ loginName: "a", password: "b" });
    expect(session.refreshToken).toBeNull();
    expect(JSON.stringify(session)).not.toContain("should-never-be-held");
  });
});

describe("how long the access token lasts", () => {
  it("is measured on the server's clock when the response has a Date header", async () => {
    // The player's clock is 3 hours fast; the server's is right.
    const skewedNow = () => Date.parse("2026-11-13T15:00:00.000Z");
    const fetch: FetchLike = async () => answer(200, { result: { data: SESSION } }, { date: "Fri, 13 Nov 2026 12:00:00 GMT" });
    const { accessTokenTtlMs } = await apiWith(fetch, skewedNow).refresh();
    expect(accessTokenTtlMs).toBe(60 * 60 * 1000);
  });

  it("falls back to the local clock without one", async () => {
    const fetch: FetchLike = async () => answer(200, { result: { data: SESSION } });
    expect((await apiWith(fetch).refresh()).accessTokenTtlMs).toBe(60 * 60 * 1000);
  });

  it("is never believed to be under 30 seconds (a wrong clock must not mean a refresh per request) or over a day", async () => {
    const fetch: FetchLike = async () => answer(200, { result: { data: SESSION } });
    const late = await apiWith(fetch, () => Date.parse("2026-11-13T18:00:00.000Z")).refresh();
    expect(late.accessTokenTtlMs).toBe(30_000);
    const early = await apiWith(fetch, () => Date.parse("2026-11-01T00:00:00.000Z")).refresh();
    expect(early.accessTokenTtlMs).toBe(24 * 60 * 60 * 1000);
  });
});

describe("failures", () => {
  const cases: Array<[string, number, string, boolean]> = [
    ["UNAUTHORIZED", 401, "unauthorized", true],
    ["FORBIDDEN", 403, "forbidden", true],
    ["CONFLICT", 409, "conflict", false],
    ["BAD_REQUEST", 400, "invalid", false],
    ["TOO_MANY_REQUESTS", 429, "rateLimited", false],
    ["PRECONDITION_FAILED", 412, "unavailable", false],
  ];
  it.each(cases)("%s → kind %s, with the server's sentence", async (code, status, kind, rejected) => {
    const fetch: FetchLike = async () => trpcError(code, "The server's own sentence.", status);
    const error = await apiWith(fetch).signIn({ loginName: "a", password: "b" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LocalAuthError);
    expect((error as LocalAuthError).kind).toBe(kind);
    expect((error as LocalAuthError).code).toBe(code);
    expect((error as LocalAuthError).message).toBe("The server's own sentence.");
    expect((error as LocalAuthError).rejected).toBe(rejected);
  });

  it("wrong credentials: UNAUTHORIZED, one request, no retry", async () => {
    const fetch = vi.fn<FetchLike>(async () => trpcError("UNAUTHORIZED", "Wrong login name or password.", 401));
    await expect(apiWith(fetch).signIn({ loginName: "a", password: "b" })).rejects.toMatchObject({
      kind: "unauthorized",
      message: "Wrong login name or password.",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("a server fault never shows its own text", async () => {
    const fetch: FetchLike = async () => trpcError("INTERNAL_SERVER_ERROR", "relation \"local_accounts\" does not exist", 500);
    const error = (await apiWith(fetch).refresh().catch((e: unknown) => e)) as LocalAuthError;
    expect(error.kind).toBe("server");
    expect(error.rejected).toBe(false);
    expect(error.message).not.toContain("local_accounts");
  });

  it("no answer at all is a network error, not a refusal", async () => {
    const fetch: FetchLike = async () => {
      throw new TypeError("Failed to fetch");
    };
    const error = (await apiWith(fetch).refresh().catch((e: unknown) => e)) as LocalAuthError;
    expect(error.kind).toBe("network");
    expect(error.rejected).toBe(false);
  });

  it("an unusable page origin is a network error at call time, not a throw at load", async () => {
    const api = createLocalAuthApi({
      baseUrl: () => {
        throw new Error("Self-hosted mode needs a page served over http(s)");
      },
      fetch: async () => answer(200, {}),
    });
    await expect(api.refresh()).rejects.toMatchObject({ kind: "network" });
  });

  it("HTML from a proxy is not the API speaking", async () => {
    const bad: FetchLike = async () => answer(502, "<html>Bad Gateway</html>");
    expect(((await apiWith(bad).refresh().catch((e: unknown) => e)) as LocalAuthError).kind).toBe("server");
    const spa: FetchLike = async () => answer(200, "<!DOCTYPE html><html></html>");
    expect(((await apiWith(spa).refresh().catch((e: unknown) => e)) as LocalAuthError).kind).toBe("network");
  });

  it("the rate limiter's own 429 body (not a tRPC error) is understood", async () => {
    const fetch: FetchLike = async () => answer(429, { statusCode: 429, error: "Too Many Requests", message: "Rate limit exceeded" });
    expect(((await apiWith(fetch).signIn({ loginName: "a", password: "b" }).catch((e: unknown) => e)) as LocalAuthError).kind).toBe("rateLimited");
  });

  it("a 200 without a usable session is a server error", async () => {
    const fetch: FetchLike = async () => answer(200, { result: { data: { uid: "l_abc" } } });
    await expect(apiWith(fetch).refresh()).rejects.toMatchObject({ kind: "server" });
  });

  it("signOut resolves on the server's answer and rejects when it could not be asked", async () => {
    await expect(apiWith(async () => answer(200, { result: { data: { signedOut: true } } })).signOut()).resolves.toBeUndefined();
    await expect(apiWith(async () => { throw new Error("offline"); }).signOut()).rejects.toMatchObject({ kind: "network" });
  });
});

describe("readableMessage", () => {
  it("turns a zod issue list into its first sentence", () => {
    const zod = JSON.stringify([{ code: "custom", message: "Display name may only contain letters, numbers, and spaces", path: ["displayName"] }]);
    expect(readableMessage(zod)).toBe("Display name may only contain letters, numbers, and spaces");
  });
  it("leaves an ordinary sentence alone", () => {
    expect(readableMessage("That name isn't allowed. Please choose another.")).toBe("That name isn't allowed. Please choose another.");
    expect(readableMessage("[not json")).toBe("[not json");
  });
});
