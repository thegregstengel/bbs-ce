/** Comms-hub v0.3 §4: the ONE chat config block, the ONE spam gate, the link block. */
import { describe, expect, it } from "vitest";
import { DEFAULT_CHAT_CONFIG, chatConfig, checkChatRate, containsLink, validateChatConfig, validateMetaSocialConfig, DEFAULT_META_SOCIAL_CONFIG } from "../index.js";

describe("chatConfig", () => {
  it("defaults in for a stored row without a chat key, and merges a partial one group at a time", () => {
    expect(chatConfig({})).toEqual(DEFAULT_CHAT_CONFIG);
    const c = chatConfig({ chat: { enabled: { galaxy: true }, burst: { messages: 5 }, retention: { corp: { days: 30 } } } });
    expect(c.enabled).toEqual({ corp: true, galaxy: true, hails: false });
    expect(c.burst).toEqual({ messages: 5, windowSeconds: 10 });
    expect(c.retention.corp).toEqual({ messages: 500, days: 30 });
    expect(c.retention.galaxy).toEqual(DEFAULT_CHAT_CONFIG.retention.galaxy);
  });

  it("corp chat stays ON by default; the new surfaces default OFF (flipped per env from the console)", () => {
    expect(DEFAULT_CHAT_CONFIG.enabled).toEqual({ corp: true, galaxy: false, hails: false });
  });

  it("validator: corp bodies may only tighten below the DB CHECK; windows and counts are positive integers", () => {
    expect(validateChatConfig(DEFAULT_CHAT_CONFIG)).toEqual([]);
    expect(validateChatConfig({ ...DEFAULT_CHAT_CONFIG, maxLength: { ...DEFAULT_CHAT_CONFIG.maxLength, corp: 501 } })).toEqual([
      expect.stringContaining("maxLength.corp"),
    ]);
    expect(validateChatConfig({ ...DEFAULT_CHAT_CONFIG, burst: { messages: 0, windowSeconds: 10 } })).toEqual([expect.stringContaining("burst.messages")]);
    expect(validateChatConfig({ ...DEFAULT_CHAT_CONFIG, linkPolicy: "maybe" as never })).toEqual([expect.stringContaining("linkPolicy")]);
    // Rides the meta_social validator the console + loader already call.
    expect(validateMetaSocialConfig({ ...DEFAULT_META_SOCIAL_CONFIG, chat: { sustained: { windowSeconds: -1 } } })).toEqual([
      expect.stringContaining("sustained.windowSeconds"),
    ]);
  });
});

describe("checkChatRate — 3 per 10s, 30 per 10min, per player across surfaces", () => {
  const t = (ms: number) => new Date(1_000_000 + ms);
  const cfg = DEFAULT_CHAT_CONFIG;

  it("passes under both windows", () => {
    expect(checkChatRate([t(0), t(1000)], cfg, t(2000))).toEqual({ ok: true });
  });

  it("burst: the 4th inside 10s waits for the oldest to age out", () => {
    expect(checkChatRate([t(0), t(1000), t(2000)], cfg, t(3000))).toEqual({ ok: false, retryAfterSeconds: 7 });
    expect(checkChatRate([t(0), t(1000), t(2000)], cfg, t(10_001))).toEqual({ ok: true });
  });

  it("sustained: 30 spread over ten minutes blocks the 31st even though the burst window is clear", () => {
    const recent = Array.from({ length: 30 }, (_, i) => t(i * 15_000)); // one every 15s for 7.5 min
    const r = checkChatRate(recent, cfg, t(30 * 15_000));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.retryAfterSeconds).toBe(600 - 30 * 15); // oldest (t0) leaves at t0+600s
  });

  it("order-independent and ignores timestamps outside the sustained window", () => {
    expect(checkChatRate([t(2000), t(0), t(1000), t(-700_000)], cfg, t(3000))).toEqual({ ok: false, retryAfterSeconds: 7 });
  });
});

describe("containsLink", () => {
  it.each(["https://evil.example/x", "see www.scam.io now", "bbs-hax.com/claim", "discord.gg/abc", "FTP://files.net", "t.co/x"])("blocks %s", (s) => {
    expect(containsLink(s)).toBe(true);
  });
  it.each(["meet at sector 12. bring fuel...", "v2.4.0 is out", "3.5 credits each", "corp.chat is quiet", "e.g. tomorrow", "ok.thanks"])("allows %s", (s) => {
    expect(containsLink(s)).toBe(false);
  });
});
