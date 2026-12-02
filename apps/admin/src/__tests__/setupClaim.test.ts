/**
 * Step 1 of the setup wizard: the wire (setup/setupApi.ts), what the form
 * checks, what each refusal says, and how the owner ends up signed in — for
 * built-in accounts and for bring-your-own Firebase (setup/claimForm.ts).
 *
 * The Firebase path cannot be walked in a browser without a real Firebase
 * project; these tests of its step logic are its coverage.
 */
import { describe, expect, it, vi } from "vitest";
import { LOGIN_NAME_MAX_LENGTH, LOGIN_NAME_MIN_LENGTH, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "@bbs/contracts/schemas";
import type { ConsoleUser } from "../auth/types.js";
import {
  DEFAULT_ACCOUNT_LIMITS,
  checkFirebaseClaim,
  checkLocalClaim,
  claimAsSignedInAccount,
  claimWithNewAccount,
  describeClaimError,
  limitsFromMethods,
  type ClaimDeps,
} from "../setup/claimForm.js";
import { SetupApiError, createSetupApi, type SetupFetch } from "../setup/setupApi.js";

const CODE_SENTENCE =
  "That setup code does not work. Use the code from the server log; after too many wrong tries it stops working — restart the server or run `bbs setup-code` for a new one.";

type Reply = { status: number; body: unknown; headers?: Record<string, string> };

function fakeFetch(replies: Reply[]) {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: unknown }> = [];
  const fetch: SetupFetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    const reply = replies.shift();
    if (!reply) throw new Error("no reply queued");
    return {
      status: reply.status,
      headers: { get: (name) => reply.headers?.[name.toLowerCase()] ?? null },
      text: async () => (typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body)),
    };
  };
  return { fetch, calls };
}

const ok = (data: unknown): Reply => ({ status: 200, body: { result: { data } } });
const refused = (status: number, code: string, message: string): Reply => ({ status, body: { error: { message, data: { code } } } });

const GOOD = { code: "k7qf 2mxd-9htr 4wpa", loginName: "Sysop", password: "correct horse battery", confirmation: "correct horse battery", captainName: "Captain Vega" };

describe("the wire", () => {
  it("setup.status is one GET to the page's own API", async () => {
    const { fetch, calls } = fakeFetch([ok({ claimed: false, hasSeason: false, building: false, authMode: "local" })]);
    const api = createSetupApi({ baseUrl: () => "http://bbs.lan", fetch });
    expect(await api.status()).toEqual({ claimed: false, hasSeason: false, building: false, authMode: "local" });
    expect(calls).toEqual([{ url: "http://bbs.lan/trpc/setup.status", method: "GET", headers: {}, body: undefined }]);
  });

  it("NOT_FOUND means this server has no setup step", async () => {
    const { fetch } = fakeFetch([refused(404, "NOT_FOUND", "This server is not a self-hosted BBS.")]);
    await expect(createSetupApi({ baseUrl: () => "", fetch }).status()).rejects.toMatchObject({ kind: "absent" });
  });

  it("setup.claim is one POST, with the secrets in the body and nowhere else", async () => {
    const { fetch, calls } = fakeFetch([ok({ userId: "l_1", role: "owner", session: { accessToken: "eyJ.secret", refreshToken: "r-secret" } })]);
    const api = createSetupApi({ baseUrl: () => "http://bbs.lan", fetch });
    const result = await api.claim({ code: "K7QF", loginName: "sysop", password: "hunter2hunter2", captainName: "Vega", refreshTransport: "body" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://bbs.lan/trpc/setup.claim");
    expect(calls[0]?.url).not.toMatch(/K7QF|hunter2/);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.headers).toEqual({ "content-type": "application/json" });
    expect(calls[0]?.body).toEqual({ code: "K7QF", loginName: "sysop", password: "hunter2hunter2", captainName: "Vega", refreshTransport: "body" });
    // The session the server attached is not handed on.
    expect(result).toEqual({ userId: "l_1", role: "owner", session: null });
    expect(JSON.stringify(result)).not.toMatch(/secret/);
  });

  it("the address limit's bare 429 (not a tRPC error) is 'rate limited', with the wait it named", async () => {
    const { fetch } = fakeFetch([{ status: 429, body: { error: "rate_limited" }, headers: { "retry-after": "41" } }]);
    const error = await createSetupApi({ baseUrl: () => "", fetch }).claim({ code: "x" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SetupApiError);
    expect(error).toMatchObject({ kind: "rateLimited", retryAfterSeconds: 41 });
  });

  it("an answer that is not the API's, and no answer at all, are told apart from a refusal", async () => {
    const html = fakeFetch([{ status: 502, body: "<html>bad gateway</html>" }]);
    await expect(createSetupApi({ baseUrl: () => "", fetch: html.fetch }).status()).rejects.toMatchObject({ kind: "server" });
    const down: SetupFetch = async () => {
      throw new TypeError("failed to fetch");
    };
    await expect(createSetupApi({ baseUrl: () => "", fetch: down }).status()).rejects.toMatchObject({ kind: "network" });
  });
});

describe("what the claim form checks before asking", () => {
  it("uses the server's limits from auth.methods, and the contract's when it could not be asked", () => {
    expect(limitsFromMethods(null)).toBe(DEFAULT_ACCOUNT_LIMITS);
    expect(limitsFromMethods({ local: null })).toBe(DEFAULT_ACCOUNT_LIMITS);
    expect(DEFAULT_ACCOUNT_LIMITS).toEqual({
      loginName: { minLength: LOGIN_NAME_MIN_LENGTH, maxLength: LOGIN_NAME_MAX_LENGTH },
      password: { minLength: PASSWORD_MIN_LENGTH, maxLength: PASSWORD_MAX_LENGTH },
    });
    const served = limitsFromMethods({
      local: { signUp: false, loginName: { minLength: 4, maxLength: 12 }, password: { minLength: 14, maxLength: 99 }, refreshTransports: ["cookie"] },
    });
    expect(served).toEqual({ loginName: { minLength: 4, maxLength: 12 }, password: { minLength: 14, maxLength: 99 } });
  });

  it("a good form: the login name normalised, the captain name tidied, the code sent as typed", () => {
    const checked = checkLocalClaim(GOOD, DEFAULT_ACCOUNT_LIMITS);
    expect(checked).toEqual({
      ok: true,
      input: { code: "k7qf 2mxd-9htr 4wpa", loginName: "sysop", password: "correct horse battery", captainName: "Captain Vega" },
    });
  });

  it("does NOT judge the setup code — case, spaces, dashes and look-alikes are the server's to forgive", () => {
    for (const code of ["k7qf2mxd9htr4wpa", " K7QF - 2MXD - 9HTR - 4WPA ", "k7qf-2mxd-9htr-4wpa", "I0L1-O000-xxxx-yyyy", "abc"]) {
      const checked = checkLocalClaim({ ...GOOD, code }, DEFAULT_ACCOUNT_LIMITS);
      expect(checked.ok, code).toBe(true);
    }
    const empty = checkLocalClaim({ ...GOOD, code: "   " }, DEFAULT_ACCOUNT_LIMITS);
    expect(empty).toMatchObject({ ok: false, problems: { code: "Enter the setup code from the server log." } });
  });

  it("says what is wrong with each field, in the web client's words", () => {
    const bad = checkLocalClaim({ code: "", loginName: "a b", password: "short", confirmation: "short", captainName: "" }, DEFAULT_ACCOUNT_LIMITS);
    expect(bad).toEqual({
      ok: false,
      problems: {
        code: "Enter the setup code from the server log.",
        loginName: `Login name must be ${LOGIN_NAME_MIN_LENGTH}-${LOGIN_NAME_MAX_LENGTH} characters: letters, digits, "_" or "-".`,
        password: `Password must be ${PASSWORD_MIN_LENGTH}-${PASSWORD_MAX_LENGTH} characters.`,
        captainName: "Choose a captain name.",
      },
    });
  });

  it("the two passwords must match; the server's own lengths are the ones applied", () => {
    expect(checkLocalClaim({ ...GOOD, confirmation: "correct horse batterx" }, DEFAULT_ACCOUNT_LIMITS)).toEqual({
      ok: false,
      problems: { confirmation: "The two passwords do not match." },
    });
    const strict = { loginName: { minLength: 3, maxLength: 24 }, password: { minLength: 30, maxLength: 200 } };
    expect(checkLocalClaim(GOOD, strict)).toMatchObject({ ok: false, problems: { password: "Password must be 30-200 characters." } });
  });

  it("a captain name that breaks the game's rule gets the game's sentence", () => {
    const checked = checkLocalClaim({ ...GOOD, captainName: "x" }, DEFAULT_ACCOUNT_LIMITS);
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.problems.captainName).toMatch(/^Captain name /);
  });
});

describe("what a refused claim says", () => {
  const say = (kind: ConstructorParameters<typeof SetupApiError>[0], message: string, retry: number | null = null) =>
    describeClaimError(new SetupApiError(kind, message, retry));

  it("a refused code: the server's one sentence, as it is — and a re-read of the status", () => {
    expect(say("unauthorized", CODE_SENTENCE)).toEqual({ message: CODE_SENTENCE, field: "code", codeRefused: true });
  });

  it("a taken login name belongs to the login-name field", () => {
    expect(say("conflict", "That login name is taken. Please choose another.")).toEqual({
      message: "That login name is taken. Please choose another.",
      field: "loginName",
      codeRefused: false,
    });
  });

  it("a screened name or a password rule: the server's sentence, on the form", () => {
    expect(say("invalid", "That name isn't allowed. Please choose another.")).toEqual({
      message: "That name isn't allowed. Please choose another.",
      field: null,
      codeRefused: false,
    });
    expect(say("invalid", "Password must be 10-200 characters.").message).toBe("Password must be 10-200 characters.");
  });

  it("rate limited: wait — the time the server named, or a minute", () => {
    expect(say("rateLimited", "Too many attempts from this address.", 41).message).toBe("Too many attempts from this address. Wait 41 seconds, then try again.");
    expect(say("rateLimited", "Too many attempts from this address.").message).toBe("Too many attempts from this address. Wait a minute, then try again.");
    expect(say("rateLimited", "The server is busy signing people in. Try again in a moment.").message).toBe(
      "The server is busy signing people in. Try again in a moment.",
    );
    expect(say("rateLimited", "x").codeRefused).toBe(false);
  });

  it("anything else is shown without guessing", () => {
    expect(say("network", "Could not reach the server. Check your connection and try again.").field).toBeNull();
    expect(describeClaimError(new Error("boom"))).toEqual({ message: "Something went wrong. Please try again.", field: null, codeRefused: false });
  });
});

const USER: ConsoleUser = { uid: "fb-1", email: "sysop@example.com", displayName: "Vega", emailVerified: true, providerIds: ["google.com"] };

function deps(over: Partial<ClaimDeps["auth"]> = {}, claim = vi.fn(async () => ({ userId: "l_1", role: "owner" as const, session: null }))) {
  const auth: ClaimDeps["auth"] = {
    mode: "local",
    currentUser: null,
    signInWithPassword: vi.fn(async () => {}),
    getIdToken: vi.fn(async () => null),
    getAppCheckToken: vi.fn(async () => null),
    ...over,
  };
  return { api: { claim }, auth, claim };
}

describe("built-in accounts: claim, then sign in THROUGH THE FACADE", () => {
  const input = { code: "K7QF-2MXD-9HTR-4WPA", loginName: "sysop", password: "correct horse battery", captainName: "Vega" };

  it("claims with the body transport (no cookie is set), then signs in with the same credentials", async () => {
    const d = deps();
    const order: string[] = [];
    d.claim.mockImplementation(async () => {
      order.push("claim");
      return { userId: "l_1", role: "owner" as const, session: null };
    });
    (d.auth.signInWithPassword as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      order.push("signIn");
    });
    expect(await claimWithNewAccount(d, input)).toEqual({ kind: "claimed" });
    expect(order).toEqual(["claim", "signIn"]);
    expect(d.claim).toHaveBeenCalledExactlyOnceWith({ ...input, refreshTransport: "body" });
    expect(d.auth.signInWithPassword).toHaveBeenCalledExactlyOnceWith("sysop", "correct horse battery");
  });

  it("a refused claim signs nobody in and is sent once", async () => {
    const d = deps({}, vi.fn(async () => Promise.reject(new SetupApiError("unauthorized", CODE_SENTENCE))));
    const outcome = await claimWithNewAccount(d, input);
    expect(outcome).toEqual({ kind: "refused", refusal: { message: CODE_SENTENCE, field: "code", codeRefused: true } });
    expect(d.claim).toHaveBeenCalledTimes(1);
    expect(d.auth.signInWithPassword).not.toHaveBeenCalled();
  });

  it("claimed but the sign-in did not go through: says so, and never claims twice", async () => {
    const d = deps({ signInWithPassword: vi.fn(async () => Promise.reject(new Error("Too many attempts. Please wait a moment and try again."))) });
    const outcome = await claimWithNewAccount(d, input);
    expect(outcome.kind).toBe("claimedSignInFailed");
    if (outcome.kind === "claimedSignInFailed") {
      expect(outcome.message).toContain('"sysop" was created');
      expect(outcome.message).toContain("Too many attempts");
      expect(outcome.message).not.toContain("correct horse");
    }
    expect(d.claim).toHaveBeenCalledTimes(1);
  });
});

describe("bring-your-own Firebase: sign in first, then only the code", () => {
  it("the form needs a code; a captain name is optional but checked when given", () => {
    expect(checkFirebaseClaim({ code: " k7qf-2mxd ", captainName: "" })).toEqual({ ok: true, input: { code: "k7qf-2mxd" } });
    expect(checkFirebaseClaim({ code: "k7qf", captainName: " Captain Vega " })).toEqual({ ok: true, input: { code: "k7qf", captainName: "Captain Vega" } });
    expect(checkFirebaseClaim({ code: "", captainName: "" })).toMatchObject({ ok: false, problems: { code: "Enter the setup code from the server log." } });
    const bad = checkFirebaseClaim({ code: "k7qf", captainName: "x" });
    expect(bad.ok).toBe(false);
  });

  it("nobody signed in: nothing is sent", async () => {
    const d = deps({ mode: "firebase" });
    expect(await claimAsSignedInAccount(d, { code: "K7QF" })).toEqual({ kind: "signInFirst" });
    expect(d.claim).not.toHaveBeenCalled();
  });

  it("signed in: the code goes with the account's bearer and App Check token — no login name, no password", async () => {
    const d = deps({ mode: "firebase", currentUser: USER, getIdToken: vi.fn(async () => "id-token"), getAppCheckToken: vi.fn(async () => "app-check") });
    expect(await claimAsSignedInAccount(d, { code: "K7QF", captainName: "Vega" })).toEqual({ kind: "claimed" });
    expect(d.claim).toHaveBeenCalledExactlyOnceWith({ code: "K7QF", captainName: "Vega" }, { authorization: "Bearer id-token", "x-firebase-appcheck": "app-check" });
    expect(d.auth.signInWithPassword).not.toHaveBeenCalled();
  });

  it("no App Check on this project: just the bearer", async () => {
    const d = deps({ mode: "firebase", currentUser: USER, getIdToken: vi.fn(async () => "id-token") });
    await claimAsSignedInAccount(d, { code: "K7QF" });
    expect(d.claim).toHaveBeenCalledExactlyOnceWith({ code: "K7QF" }, { authorization: "Bearer id-token" });
  });

  it("the server asks for a captain name: its sentence is shown", async () => {
    const d = deps(
      { mode: "firebase", currentUser: USER, getIdToken: vi.fn(async () => "id-token") },
      vi.fn(async () => Promise.reject(new SetupApiError("invalid", "Choose a captain name."))),
    );
    expect(await claimAsSignedInAccount(d, { code: "K7QF" })).toEqual({
      kind: "refused",
      refusal: { message: "Choose a captain name.", field: null, codeRefused: false },
    });
  });

  it("a session that has ended (no token) is 'sign in first'; a token that cannot be fetched is a refusal, not a crash", async () => {
    const ended = deps({ mode: "firebase", currentUser: USER });
    expect(await claimAsSignedInAccount(ended, { code: "K7QF" })).toEqual({ kind: "signInFirst" });
    const broken = deps({ mode: "firebase", currentUser: USER, getIdToken: vi.fn(async () => Promise.reject(new Error("offline"))) });
    expect((await claimAsSignedInAccount(broken, { code: "K7QF" })).kind).toBe("refused");
    expect(broken.claim).not.toHaveBeenCalled();
  });
});
