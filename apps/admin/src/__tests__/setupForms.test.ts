/**
 * Steps 2 and 3 of the setup wizard as data: the `site` payload against the
 * REAL validator from @bbs/domain (imported, not restated), and the season
 * form's generated id, seed and preset mapping.
 */
import { describe, expect, it } from "vitest";
import { FIRST_SEASON_PRESETS } from "@bbs/contracts/schemas";
import { DEFAULT_SITE_CONFIG, INVITE_CODE_PATTERN, SITE_MOTD_MAX_LENGTH, SITE_NAME_MAX_LENGTH, validateSiteConfig, type SiteConfig } from "@bbs/domain";
import {
  GENERATED_INVITE_CODE_LENGTH,
  INVITE_CODE_ALPHABET,
  SITE_KEY,
  SITE_SCOPE,
  generateInviteCode,
  hasProblems,
  initialSiteFields,
  sitePayload,
  siteProblems,
  siteProblemsFromServer,
} from "../setup/siteForm.js";
import {
  INLINE_BUILD_MAX_SECTORS,
  SIZE_OPTIONS,
  buildIsDeferred,
  checkSeason,
  initialSeasonFields,
  maxPlayersOf,
  randomSeed,
  sectorsOf,
  slugFromName,
  suggestedMaxPlayers,
} from "../setup/seasonForm.js";

const bytes = (...values: number[]) => Uint8Array.from(values);

describe("the site form's payload", () => {
  const typed: SiteConfig = { name: "  Rusty Nebula BBS ", sysopContact: " sysop@example.test ", motd: "Fresh paint.\nMind the airlock.  ", signUp: "code", inviteCode: " AB12-CD34 " };

  it("is written at global / site", () => {
    expect([SITE_SCOPE, SITE_KEY]).toEqual(["global", "site"]);
  });

  it("is the five fields, trimmed — and the server's validator accepts it", () => {
    const payload = sitePayload(typed);
    expect(payload).toEqual({ name: "Rusty Nebula BBS", sysopContact: "sysop@example.test", motd: "Fresh paint.\nMind the airlock.", signUp: "code", inviteCode: "AB12-CD34" });
    expect(Object.keys(payload).sort()).toEqual(Object.keys(DEFAULT_SITE_CONFIG).sort());
    expect(validateSiteConfig(payload)).toEqual([]);
    expect(hasProblems(siteProblems(payload))).toBe(false);
  });

  it("the untouched defaults are valid, and so is what the wizard pre-fills", () => {
    expect(validateSiteConfig(sitePayload(DEFAULT_SITE_CONFIG))).toEqual([]);
    const prefilled = initialSiteFields(DEFAULT_SITE_CONFIG, true);
    expect(prefilled.motd).not.toBe("");
    expect(prefilled.signUp).toBe("open");
    expect(validateSiteConfig(sitePayload(prefilled))).toEqual([]);
    // The Site page shows what is stored, as it is.
    expect(initialSiteFields(DEFAULT_SITE_CONFIG, false)).toEqual(DEFAULT_SITE_CONFIG);
    // A stored message of the day is never replaced by the suggestion.
    expect(initialSiteFields({ ...DEFAULT_SITE_CONFIG, motd: "Hello" }, true).motd).toBe("Hello");
  });

  it("an invite code kept for later rides along with the open policy", () => {
    const payload = sitePayload({ ...typed, signUp: "open" });
    expect(payload.inviteCode).toBe("AB12-CD34");
    expect(validateSiteConfig(payload)).toEqual([]);
  });

  it("every complaint of the real validator lands on its field", () => {
    const bad: SiteConfig = { name: "x".repeat(SITE_NAME_MAX_LENGTH + 1), sysopContact: "ok", motd: "y".repeat(SITE_MOTD_MAX_LENGTH + 1), signUp: "code", inviteCode: "" };
    const raw = validateSiteConfig(bad);
    expect(raw.length).toBe(3);
    const problems = siteProblems(bad);
    expect(Object.keys(problems).sort()).toEqual(["inviteCode", "motd", "name"]);
    expect(problems.name).toBe(`The name must be at most ${SITE_NAME_MAX_LENGTH} characters.`);
    expect(problems.motd).toBe(`The message of the day must be at most ${SITE_MOTD_MAX_LENGTH} characters.`);
    expect(problems.inviteCode).toBe("Choose an invite code, or press Generate.");
    expect(problems.form).toBeUndefined();
  });

  it("a code with a space in it is refused before it is sent", () => {
    const problems = siteProblems({ ...DEFAULT_SITE_CONFIG, signUp: "code", inviteCode: "two words" });
    expect(problems.inviteCode).toMatch(/^The invite code must be 6-64 /);
  });

  it("the server's refusal (the validator's lines, joined) is sorted the same way", () => {
    const bad: SiteConfig = { ...DEFAULT_SITE_CONFIG, name: "x".repeat(SITE_NAME_MAX_LENGTH + 1), signUp: "code" };
    const fromServer = siteProblemsFromServer(validateSiteConfig(bad).join("\n"));
    expect(fromServer).toEqual(siteProblems(bad));
    // Anything else the server says is shown whole.
    expect(siteProblemsFromServer("Admin role required")).toEqual({ form: "Admin role required" });
  });
});

describe("a generated invite code", () => {
  it("has an alphabet of exactly 32 characters with no look-alikes", () => {
    expect(INVITE_CODE_ALPHABET).toHaveLength(32);
    expect(new Set(INVITE_CODE_ALPHABET).size).toBe(32);
    expect(INVITE_CODE_ALPHABET).not.toMatch(/[IO01a-z\s]/);
  });

  it("is XXXX-XXXX-XXXX-XXXX and passes the server's own pattern, for any bytes", () => {
    for (const fill of [0, 1, 31, 32, 127, 200, 255]) {
      const code = generateInviteCode(new Uint8Array(GENERATED_INVITE_CODE_LENGTH).fill(fill));
      expect(code).toMatch(/^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
      expect(INVITE_CODE_PATTERN.test(code)).toBe(true);
      expect(validateSiteConfig({ ...DEFAULT_SITE_CONFIG, signUp: "code", inviteCode: code })).toEqual([]);
    }
  });

  it("uses every byte it is given, and refuses too few", () => {
    const a = generateInviteCode(Uint8Array.from({ length: GENERATED_INVITE_CODE_LENGTH }, (_, i) => i));
    expect(a).toBe("ABCD-EFGH-JKLM-NPQR");
    expect(() => generateInviteCode(new Uint8Array(4))).toThrow();
  });
});

describe("the season form", () => {
  it("offers the contract's three presets, with their own numbers, then custom", () => {
    expect(SIZE_OPTIONS.map((o) => o.choice)).toEqual(["small", "medium", "large", "custom"]);
    for (const preset of ["small", "medium", "large"] as const) {
      const option = SIZE_OPTIONS.find((o) => o.choice === preset);
      expect(option?.sectorCount).toBe(FIRST_SEASON_PRESETS[preset].sectorCount);
      expect(option?.maxPlayers).toBe(FIRST_SEASON_PRESETS[preset].maxPlayers);
      expect(sectorsOf({ size: preset, customSectors: "77" })).toBe(FIRST_SEASON_PRESETS[preset].sectorCount);
      expect(maxPlayersOf({ size: preset, customSectors: "77", maxPlayers: "" })).toBe(FIRST_SEASON_PRESETS[preset].maxPlayers);
    }
    expect(SIZE_OPTIONS.at(-1)).toMatchObject({ sectorCount: null, maxPlayers: null });
  });

  it("knows which sizes are built in the background", () => {
    expect(INLINE_BUILD_MAX_SECTORS).toBe(5_000);
    expect(buildIsDeferred(FIRST_SEASON_PRESETS.small.sectorCount)).toBe(false);
    expect(buildIsDeferred(FIRST_SEASON_PRESETS.medium.sectorCount)).toBe(false);
    expect(buildIsDeferred(5_001)).toBe(true);
    expect(buildIsDeferred(FIRST_SEASON_PRESETS.large.sectorCount)).toBe(true);
  });

  it("makes an id from the name", () => {
    expect(slugFromName("Rusty Nebula — Season 1!")).toBe("rusty-nebula-season-1");
    expect(slugFromName("  Café  Été ")).toBe("cafe-ete");
    expect(slugFromName("AstraPrime")).toBe("astraprime");
    expect(slugFromName("!!!")).toBe("season-1");
    expect(slugFromName("ab")).toBe("season-ab");
    const long = slugFromName("x".repeat(70) + " y");
    expect(long.length).toBeLessThanOrEqual(64);
    expect(long).toMatch(/^[a-z0-9-]+$/);
    expect(long.endsWith("-")).toBe(false);
  });

  it("makes a seed from random bytes", () => {
    expect(randomSeed(bytes(0, 1, 2, 3, 254, 255, 16, 32))).toBe("00010203feff1020");
    expect(() => randomSeed(bytes(1, 2))).toThrow();
  });

  it("a name and nothing else is enough: small, open-ended, generated id, the given seed", () => {
    const checked = checkSeason({ ...initialSeasonFields("00010203feff1020"), name: " Rusty Nebula " });
    expect(checked).toEqual({
      ok: true,
      input: { id: "rusty-nebula", name: "Rusty Nebula", seed: "00010203feff1020", sectorCount: 1_000, maxPlayers: 50, pvpEnabled: true },
    });
    if (checked.ok) expect("durationDays" in checked.input).toBe(false);
  });

  it("a length in days, a typed cap and an id of one's own are sent as typed", () => {
    const checked = checkSeason({ ...initialSeasonFields("seed"), name: "Big One", size: "large", maxPlayers: "400", openEnded: false, durationDays: "120", id: "season-2", pvpEnabled: false });
    expect(checked).toEqual({
      ok: true,
      input: { id: "season-2", name: "Big One", seed: "seed", sectorCount: 20_000, maxPlayers: 400, durationDays: 120, pvpEnabled: false },
    });
  });

  it("custom: the number typed, with one captain per twenty sectors unless a cap is typed", () => {
    const fields = { ...initialSeasonFields("seed"), name: "Custom", size: "custom" as const, customSectors: "6000" };
    expect(checkSeason(fields)).toMatchObject({ ok: true, input: { sectorCount: 6_000, maxPlayers: 300 } });
    expect(suggestedMaxPlayers(20)).toBe(2);
    expect(suggestedMaxPlayers(65_536)).toBe(3_277);
    expect(suggestedMaxPlayers(1_000)).toBe(FIRST_SEASON_PRESETS.small.maxPlayers);
    expect(suggestedMaxPlayers(20_000)).toBe(FIRST_SEASON_PRESETS.large.maxPlayers);
  });

  it("says what is wrong, field by field, before the server has to", () => {
    const checked = checkSeason({ ...initialSeasonFields(""), name: "ab", size: "custom", customSectors: "12", maxPlayers: "1", openEnded: false, durationDays: "0", id: "Bad Id" });
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(Object.keys(checked.problems).sort()).toEqual(["customSectors", "durationDays", "id", "maxPlayers", "name", "seed"]);
    const tooBig = checkSeason({ ...initialSeasonFields("s"), name: "Huge", size: "custom", customSectors: "70000" });
    expect(tooBig).toMatchObject({ ok: false, problems: { customSectors: "Sectors must be a whole number from 20 to 65,536." } });
    const notANumber = checkSeason({ ...initialSeasonFields("s"), name: "Huge", size: "custom", customSectors: "lots" });
    expect(notANumber.ok).toBe(false);
  });
});
