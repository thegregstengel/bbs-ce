/** Comms-hub v0.3 §1.2/§3: post body gate + mention parsing/resolution (pure). */
import { describe, expect, it } from "vitest";
import { DEFAULT_PROFANITY_DENYLIST, mentionCandidates, resolveMentions, validatePostBody } from "../index.js";

const bounds = { minLength: 1, maxLength: 280 };

describe("validatePostBody", () => {
  it("accepts an ordinary sentence and collapses runs of spaces", () => {
    expect(validatePostBody("  Buying   organics at Kessel, 90cr!  ", [], bounds)).toEqual({ ok: true, body: "Buying organics at Kessel, 90cr!" });
  });
  it("rejects profanity, over-length, empty, and markup/control characters with distinct codes", () => {
    expect(validatePostBody("what the fuck", DEFAULT_PROFANITY_DENYLIST, bounds)).toMatchObject({ ok: false, code: "PROFANITY" });
    expect(validatePostBody("x".repeat(281), [], bounds)).toMatchObject({ ok: false, code: "BAD_LENGTH" });
    expect(validatePostBody("   ", [], bounds)).toMatchObject({ ok: false, code: "BAD_LENGTH" });
    expect(validatePostBody("<b>hi</b>", [], bounds)).toMatchObject({ ok: false, code: "BAD_CHARS" });
    expect(validatePostBody("line\nbreak", [], bounds)).toMatchObject({ ok: false, code: "BAD_CHARS" });
    expect(validatePostBody("zero​width", [], bounds)).toMatchObject({ ok: false, code: "BAD_CHARS" });
  });
  it("keeps @ so mentions survive the charset gate", () => {
    expect(validatePostBody("@Han Solo meet at 12", [], bounds)).toMatchObject({ ok: true });
  });
});

describe("mentionCandidates", () => {
  it("lists every @ with its phrases longest-first, up to three words", () => {
    expect(mentionCandidates("hey @Han Solo and @HUNT, also @a b c d")).toEqual([
      { at: 4, phrases: ["Han Solo and", "Han Solo", "Han"] },
      { at: 18, phrases: ["HUNT"] },
      { at: 30, phrases: ["a b c", "a b", "a"] },
    ]);
  });
  it("ignores emails and a bare @", () => {
    expect(mentionCandidates("mail me@example and @ nothing")).toEqual([]);
  });
});

describe("resolveMentions", () => {
  const known = {
    players: [
      { id: "p1", handle: "Han Solo" },
      { id: "p2", handle: "Han" },
      { id: "p3", handle: "SauceLord" },
    ],
    corps: [{ id: "c1", name: "Hunt" }],
  };
  it("takes the LONGEST phrase that names someone, players before corps, case-insensitively", () => {
    expect(resolveMentions("@han solo and @HUNT and @saucelord", known)).toEqual([
      { kind: "player", id: "p1", name: "Han Solo" },
      { kind: "corp", id: "c1", name: "Hunt" },
      { kind: "player", id: "p3", name: "SauceLord" },
    ]);
  });
  it("falls back to the shorter handle when the longer phrase names nobody", () => {
    expect(resolveMentions("@Han is here", known)).toEqual([{ kind: "player", id: "p2", name: "Han" }]);
  });
  it("leaves unknown mentions as plain text and dedupes a target written twice", () => {
    expect(resolveMentions("@nobody @HUNT @hunt @Hunt", known)).toEqual([{ kind: "corp", id: "c1", name: "Hunt" }]);
  });
});
