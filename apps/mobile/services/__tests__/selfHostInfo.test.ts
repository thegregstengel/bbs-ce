/**
 * What a self-hosted page asks its own server before sign-in — `site.info`
 * (services/siteInfo.ts) and `setup.status` (services/setupStatus.ts) — and,
 * as important, that the hosted web build and the Android app ask NOTHING.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetRuntimeSettingsForTests } from "../../config/runtimeConfig";
import { fetchSetupPhase, setupPhaseOf } from "../setupStatus";
import { getSiteInfo, loadSiteInfo, parseSiteInfo, reloadSiteInfo, resetSiteInfoForTests, subscribeSiteInfo } from "../siteInfo";
import { publicQuery, type PublicFetch } from "../selfHostApi";

type Globals = { __BBS__?: unknown; location?: unknown };
const globals = globalThis as Globals;
const UNKNOWN = { name: null, sysopContact: null, motd: null, signUp: null };

function page(settings: unknown, origin = "https://bbs.example") {
  globals.__BBS__ = settings;
  globals.location = { origin };
  resetRuntimeSettingsForTests();
  resetSiteInfoForTests();
}

/** A stand-in for `fetch` that answers every request with one tRPC result. */
function answering(data: unknown, ok = true) {
  return vi.fn<PublicFetch>(async () => ({ ok, status: ok ? 200 : 500, json: async () => (ok ? { result: { data } } : { error: { message: "no" } }) }));
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => page(undefined));
afterEach(() => {
  delete globals.__BBS__;
  delete globals.location;
  resetRuntimeSettingsForTests();
  resetSiteInfoForTests();
});

describe("site.info", () => {
  it("is read defensively: a wrong type is simply unknown", () => {
    expect(parseSiteInfo({ name: "Rusty Nebula BBS", sysopContact: "sysop on the forum", motd: "Be kind.", signUp: "code" })).toEqual({
      name: "Rusty Nebula BBS",
      sysopContact: "sysop on the forum",
      motd: "Be kind.",
      signUp: "code",
    });
    expect(parseSiteInfo({ name: null, sysopContact: "", motd: "   ", signUp: "open" })).toEqual({ ...UNKNOWN, signUp: "open" });
    expect(parseSiteInfo({ name: 42, sysopContact: ["x"], motd: {}, signUp: "maybe", inviteCode: "never-read" })).toEqual(UNKNOWN);
    for (const junk of [null, undefined, "text", 7, []]) expect(parseSiteInfo(junk)).toEqual(UNKNOWN);
  });

  it.each([undefined, { selfHosted: false }, { selfHosted: "true" }, { authMode: "local" }])(
    "the hosted game and Android (%j) never ask: no request, everything unknown",
    async (settings) => {
      page(settings);
      const fetch = answering({ name: "Should Not Be Asked" });
      loadSiteInfo(fetch);
      reloadSiteInfo(fetch);
      expect(getSiteInfo()).toEqual(UNKNOWN);
      await settle();
      expect(fetch).not.toHaveBeenCalled();
      expect(getSiteInfo()).toEqual(UNKNOWN);
    },
  );

  it("a self-hosted page asks its OWN origin once, without credentials, and tells its listeners", async () => {
    page({ selfHosted: true, authMode: "local" }, "http://192.168.1.20:8080");
    const fetch = answering({ name: "Rusty Nebula BBS", sysopContact: null, motd: "Be kind.", signUp: "open" });
    const listener = vi.fn();
    const stop = subscribeSiteInfo(listener);

    loadSiteInfo(fetch);
    loadSiteInfo(fetch);
    expect(getSiteInfo()).toEqual(UNKNOWN); // not yet
    await settle();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith("http://192.168.1.20:8080/trpc/site.info", { method: "GET", credentials: "omit" });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getSiteInfo()).toEqual({ name: "Rusty Nebula BBS", sysopContact: null, motd: "Be kind.", signUp: "open" });

    // Asked again only when told the answer has changed.
    reloadSiteInfo(answering({ name: "Renamed BBS", signUp: "closed" }));
    await settle();
    expect(getSiteInfo().name).toBe("Renamed BBS");
    expect(listener).toHaveBeenCalledTimes(2);
    stop();
  });

  it("a server that cannot be asked leaves everything unknown", async () => {
    page({ selfHosted: true });
    const listener = vi.fn();
    subscribeSiteInfo(listener);
    loadSiteInfo(answering(null, false));
    await settle();
    reloadSiteInfo(vi.fn<PublicFetch>(async () => { throw new Error("offline"); }));
    await settle();
    expect(getSiteInfo()).toEqual(UNKNOWN);
    expect(listener).not.toHaveBeenCalled();
  });

  it("never sends a self-hosted page's question to another host", async () => {
    // No usable page origin: there is no safe place to ask, so it does not ask anyone.
    page({ selfHosted: true }, "file://");
    const fetch = answering({});
    await expect(publicQuery("site.info", fetch)).rejects.toThrow(/Self-hosted mode needs a page served over http/);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("setup.status", () => {
  it("becomes one of four phases", () => {
    expect(setupPhaseOf({ claimed: false, hasSeason: false, building: false, authMode: "local" })).toBe("unclaimed");
    expect(setupPhaseOf({ claimed: true, hasSeason: false, building: false })).toBe("noSeason");
    expect(setupPhaseOf({ claimed: true, hasSeason: false, building: true })).toBe("building");
    expect(setupPhaseOf({ claimed: true, hasSeason: true, building: false })).toBe("ready");
    // A second galaxy being built while a season exists: the normal screens.
    expect(setupPhaseOf({ claimed: true, hasSeason: true, building: true })).toBe("ready");
  });

  it("an answer this build does not understand is 'ready' — the normal screens, never a dead end", () => {
    for (const junk of [null, undefined, "ok", [], {}, { claimed: "no" }, { claimed: true, hasSeason: 0 }]) expect(setupPhaseOf(junk)).toBe("ready");
  });

  it("asks the page's own origin, and rejects when it cannot be asked", async () => {
    page({ selfHosted: true });
    const fetch = answering({ claimed: true, hasSeason: false, building: true });
    await expect(fetchSetupPhase(fetch)).resolves.toBe("building");
    expect(fetch).toHaveBeenCalledWith("https://bbs.example/trpc/setup.status", { method: "GET", credentials: "omit" });
    await expect(fetchSetupPhase(answering(null, false))).rejects.toThrow("setup.status did not answer");
  });

  it("a server with no setup.status at all (404) has nothing to wait for: ready", async () => {
    page({ selfHosted: true });
    const notFound = vi.fn<PublicFetch>(async () => ({ ok: false, status: 404, json: async () => ({ error: { message: "This server is not a self-hosted BBS." } }) }));
    await expect(fetchSetupPhase(notFound)).resolves.toBe("ready");
  });
});
