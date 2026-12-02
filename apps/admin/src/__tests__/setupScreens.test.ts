/**
 * Which screen a console page shows (setup/screens.ts), for every
 * combination of flavour × server state × who is signed in — and that the
 * hosted flavour never asks `setup.*`.
 */
import { describe, expect, it, vi } from "vitest";
import type { AdminRole, SetupStatusOutput } from "@bbs/contracts/schemas";
import { selfHostPagesFor, type SelfHostPages } from "../console.js";
import { chooseScreen, chooseStep, statusPollMs, type Roster, type Screen, type StatusState, type Who } from "../setup/screens.js";
import { createSetupApi, type SetupFetch } from "../setup/setupApi.js";
import { consolePath, finishLinks, isSetupAddress } from "../setup/links.js";

const status = (over: Partial<SetupStatusOutput>): StatusState => ({
  kind: "known",
  status: { claimed: false, hasSeason: false, building: false, authMode: "local", ...over },
});
const UNCLAIMED = status({});
const UNFINISHED = status({ claimed: true });
const BUILDING = status({ claimed: true, building: true });
const READY = status({ claimed: true, hasSeason: true });

const role = (r: AdminRole): Roster => ({ kind: "role", role: r });
const NOT_ON_ROSTER: Roster = { kind: "notOnRoster" };

/** who × roster, as the console can actually be. */
const PEOPLE: Array<{ name: string; who: Who; roster: Roster }> = [
  { name: "signed out", who: "signedOut", roster: NOT_ON_ROSTER },
  { name: "owner", who: "signedIn", roster: role("owner") },
  { name: "admin", who: "signedIn", roster: role("admin") },
  { name: "moderator", who: "signedIn", roster: role("moderator") },
  { name: "viewer", who: "signedIn", roster: role("viewer") },
  { name: "signed in, not on the roster", who: "signedIn", roster: NOT_ON_ROSTER },
];

describe("the hosted console", () => {
  const states: StatusState[] = [{ kind: "loading" }, { kind: "absent" }, { kind: "unreachable", message: "x" }, UNCLAIMED, UNFINISHED, BUILDING, READY];

  it("is always the console — whatever a status would say, whoever is signed in", () => {
    for (const state of states) {
      for (const person of [...PEOPLE, { name: "starting", who: "loading" as Who, roster: { kind: "loading" } as Roster }]) {
        expect(chooseScreen({ selfHosted: false, status: state, who: person.who, roster: person.roster }), person.name).toBe("console");
        expect(chooseScreen({ selfHosted: false, status: state, who: person.who, roster: person.roster, finishing: true })).toBe("console");
      }
    }
  });

  it("is given no self-hosted pages even if some are passed — so nothing mounts the gate that asks setup.status", () => {
    const pages = { Gate: () => null, SitePage: () => null } as unknown as SelfHostPages;
    expect(selfHostPagesFor({ selfHosted: false }, pages)).toBeNull();
    expect(selfHostPagesFor({ selfHosted: false }, undefined)).toBeNull();
    expect(selfHostPagesFor({ selfHosted: true }, pages)).toBe(pages);
    expect(selfHostPagesFor({ selfHosted: true }, undefined)).toBeNull();
  });

  it("deciding its screen sends nothing: a transport that is never called", () => {
    const fetch = vi.fn<SetupFetch>();
    const api = createSetupApi({ baseUrl: () => "https://api.example", fetch });
    // What the hosted flavour does with a setup API in reach: nothing.
    const pages = selfHostPagesFor({ selfHosted: false }, { Gate: () => null, SitePage: () => null } as unknown as SelfHostPages);
    if (pages) void api.status();
    expect(chooseScreen({ selfHosted: false, status: { kind: "loading" }, who: "signedOut", roster: NOT_ON_ROSTER })).toBe("console");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("a self-hosted console", () => {
  const screen = (state: StatusState, person: { who: Who; roster: Roster }, extra: { finishing?: boolean; dismissed?: boolean } = {}): Screen =>
    chooseScreen({ selfHosted: true, status: state, who: person.who, roster: person.roster, ...extra });

  it("waits for the status before showing anything", () => {
    for (const person of PEOPLE) expect(screen({ kind: "loading" }, person)).toBe("loading");
  });

  it("is the plain console on a server with no setup step (NOT_FOUND)", () => {
    for (const person of PEOPLE) expect(screen({ kind: "absent" }, person)).toBe("console");
  });

  it("says so when the server cannot be asked", () => {
    for (const person of PEOPLE) expect(screen({ kind: "unreachable", message: "down" }, person)).toBe("unreachable");
  });

  it("UNCLAIMED: the claim form for everyone — never the sign-in wall, never 'not a console user'", () => {
    for (const person of PEOPLE) expect(screen(UNCLAIMED, person), person.name).toBe("claim");
    // …even before the account system has said who is signed in.
    expect(screen(UNCLAIMED, { who: "loading", roster: { kind: "loading" } })).toBe("claim");
  });

  it("CLAIMED, NO SEASON: signed out gets the console (its sign-in wall), never the claim form", () => {
    expect(screen(UNFINISHED, PEOPLE[0]!)).toBe("console");
    expect(screen(BUILDING, PEOPLE[0]!)).toBe("console");
  });

  it("CLAIMED, NO SEASON: an owner or admin is offered the remaining steps", () => {
    expect(screen(UNFINISHED, { who: "signedIn", roster: role("owner") })).toBe("continue");
    expect(screen(UNFINISHED, { who: "signedIn", roster: role("admin") })).toBe("continue");
    expect(screen(BUILDING, { who: "signedIn", roster: role("owner") })).toBe("continue");
  });

  it("CLAIMED, NO SEASON: lower roles and non-roster accounts get the console (their shell, or the refusal)", () => {
    expect(screen(UNFINISHED, { who: "signedIn", roster: role("moderator") })).toBe("console");
    expect(screen(UNFINISHED, { who: "signedIn", roster: role("viewer") })).toBe("console");
    expect(screen(UNFINISHED, { who: "signedIn", roster: NOT_ON_ROSTER })).toBe("console");
  });

  it("CLAIMED, NO SEASON: waits while the account or its role is still being looked up", () => {
    expect(screen(UNFINISHED, { who: "loading", roster: { kind: "loading" } })).toBe("loading");
    expect(screen(UNFINISHED, { who: "signedIn", roster: { kind: "loading" } })).toBe("loading");
  });

  it("CLAIMED, NO SEASON: an admin who chose 'open the console' gets the console", () => {
    expect(screen(UNFINISHED, { who: "signedIn", roster: role("owner") }, { dismissed: true })).toBe("console");
  });

  it("READY: the console for everyone", () => {
    for (const person of PEOPLE) expect(screen(READY, person), person.name).toBe("console");
  });

  it("READY, reached in this page: the wizard stays for its finish screen, for the admin only", () => {
    expect(screen(READY, { who: "signedIn", roster: role("owner") }, { finishing: true })).toBe("continue");
    expect(screen(READY, { who: "signedOut", roster: NOT_ON_ROSTER }, { finishing: true })).toBe("console");
    expect(screen(READY, { who: "signedIn", roster: role("owner") }, { finishing: true, dismissed: true })).toBe("console");
  });
});

describe("the remaining steps", () => {
  const known = (over: Partial<SetupStatusOutput>) => ({ claimed: true, hasSeason: false, building: false, authMode: "local" as const, ...over });
  const base = { siteNamed: false, siteStepDone: false, backToSite: false };

  it("an unnamed BBS starts at step 2; a named one at step 3", () => {
    expect(chooseStep({ ...base, status: known({}) })).toBe("site");
    expect(chooseStep({ ...base, status: known({}), siteNamed: true })).toBe("season");
  });

  it("waits while the site settings are loading", () => {
    expect(chooseStep({ ...base, status: known({}), siteNamed: null })).toBeNull();
  });

  it("saving or skipping step 2 moves to step 3; 'back' returns", () => {
    expect(chooseStep({ ...base, status: known({}), siteStepDone: true })).toBe("season");
    expect(chooseStep({ ...base, status: known({}), siteStepDone: true, backToSite: true })).toBe("site");
  });

  it("a galaxy being built wins over both forms — no second create", () => {
    expect(chooseStep({ ...base, status: known({ building: true }) })).toBe("building");
    expect(chooseStep({ ...base, status: known({ building: true }), siteStepDone: true, backToSite: true })).toBe("building");
  });

  it("a season is the finish screen", () => {
    expect(chooseStep({ ...base, status: known({ hasSeason: true }) })).toBe("finish");
    expect(chooseStep({ ...base, status: known({ hasSeason: true, building: true }) })).toBe("finish");
  });
});

describe("polling setup.status", () => {
  it("gently while building, slowly while unclaimed, otherwise not at all", () => {
    expect(statusPollMs(BUILDING)).toBe(3_000);
    expect(statusPollMs(UNCLAIMED)).toBe(20_000);
    expect(statusPollMs(UNFINISHED)).toBeNull();
    expect(statusPollMs(READY)).toBeNull();
    expect(statusPollMs(status({ claimed: true, hasSeason: true, building: true }))).toBeNull();
    expect(statusPollMs({ kind: "loading" })).toBeNull();
    expect(statusPollMs({ kind: "absent" })).toBeNull();
    expect(statusPollMs({ kind: "unreachable", message: "x" })).toBeNull();
  });
});

describe("addresses, from the base path", () => {
  it("knows the address the server log names", () => {
    expect(isSetupAddress("/admin/setup", "/admin/")).toBe(true);
    expect(isSetupAddress("/admin/setup/", "/admin/")).toBe(true);
    expect(isSetupAddress("/admin/", "/admin/")).toBe(false);
    expect(isSetupAddress("/admin/setup/more", "/admin/")).toBe(false);
    expect(isSetupAddress("/setup", "/")).toBe(true);
    expect(isSetupAddress("/console/setup", "/console/")).toBe(true);
  });

  it("finds the game and the manual one level above the console", () => {
    expect(finishLinks("/admin/")).toEqual({ console: "/admin/", player: "/", docs: "/docs/" });
    expect(finishLinks("/bbs/admin/")).toEqual({ console: "/bbs/admin/", player: "/bbs/", docs: "/bbs/docs/" });
    expect(finishLinks("/")).toEqual({ console: "/", player: null, docs: null });
    expect(consolePath("/admin")).toBe("/admin/");
  });
});
