/**
 * Accounts hardening — the pure parts, with fixed inputs and no database:
 * the lockout ladder, reset codes, the hash gate and the access-token cutoff
 * table. The database half and the wire are in
 * auth-hardening.integration.test.ts; the rate buckets in auth-ratelimit.test.ts.
 */
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { createAccessCutoffs } from "../auth/accessCutoff.js";
import { ACCESS_TOKEN_TTL_SECONDS } from "../auth/accessToken.js";
import { HASH_CONCURRENCY, HASH_QUEUE_MAX, HashGateBusyError, createHashGate } from "../auth/hashGate.js";
import { LOCKOUT_BASE_SECONDS, LOCKOUT_MAX_SECONDS, LOCKOUT_THRESHOLD, lockoutSeconds } from "../auth/lockout.js";
import {
  RESET_CODE_BYTES,
  RESET_CODE_MAX_ATTEMPTS,
  RESET_CODE_TTL_MS,
  formatResetCode,
  hashResetCode,
  normalizeResetCode,
  resetCodeHashesEqual,
} from "../auth/resetCode.js";

describe("lockout ladder", () => {
  it("is the documented one: four free attempts, then 30 s doubling to a 15-minute cap", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 50].map(lockoutSeconds)).toEqual([0, 0, 0, 0, 30, 60, 120, 240, 480, 900, 900, 900]);
    expect({ LOCKOUT_THRESHOLD, LOCKOUT_BASE_SECONDS, LOCKOUT_MAX_SECONDS }).toEqual({
      LOCKOUT_THRESHOLD: 5,
      LOCKOUT_BASE_SECONDS: 30,
      LOCKOUT_MAX_SECONDS: 900,
    });
  });

  it("never exceeds the cap, however many attempts", () => {
    for (const attempts of [0, 1, 100, 10_000, Number.MAX_SAFE_INTEGER]) {
      expect(lockoutSeconds(attempts)).toBeLessThanOrEqual(LOCKOUT_MAX_SECONDS);
    }
  });
});

describe("reset codes", () => {
  it("is 80 bits shown as four groups of four, from an alphabet with no look-alikes", () => {
    expect(RESET_CODE_BYTES).toBe(10);
    expect(formatResetCode(Buffer.alloc(10, 0))).toBe("0000-0000-0000-0000");
    expect(formatResetCode(Buffer.alloc(10, 0xff))).toBe("ZZZZ-ZZZZ-ZZZZ-ZZZZ");
    // 0x08 0x42 0x10 0x84 0x21 … is the 5-bit value 1 sixteen times over.
    expect(formatResetCode(Buffer.from("08421084210842108421", "hex"))).toBe("1111-1111-1111-1111");
    for (let i = 0; i < 200; i++) {
      const code = formatResetCode(Buffer.from(Array.from({ length: 10 }, (_, b) => (i * 37 + b * 101) & 0xff)));
      expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
      expect(code).not.toMatch(/[ILOU]/);
    }
  });

  it("different random bytes give different codes (nothing is lost in the encoding)", () => {
    const a = formatResetCode(Buffer.from("00000000000000000001", "hex"));
    const b = formatResetCode(Buffer.from("80000000000000000000", "hex"));
    expect(a).toBe("0000-0000-0000-0001");
    expect(b).toBe("G000-0000-0000-0000");
  });

  it("refuses to make a code from the wrong number of bytes", () => {
    expect(() => formatResetCode(Buffer.alloc(9))).toThrow();
    expect(() => formatResetCode(Buffer.alloc(11))).toThrow();
  });

  it("forgives how a person types it: case, spaces, dashes, and I/L/O for 1/1/0", () => {
    const canonical = "K7QF2MXD9HTR4W10";
    for (const typed of ["K7QF-2MXD-9HTR-4W10", "k7qf-2mxd-9htr-4w10", " K7QF 2MXD 9HTR 4W10 ", "k7qf2mxd9htr4wlo", "K7QF-2MXD-9HTR-4WIO"]) {
      expect(normalizeResetCode(typed)).toBe(canonical);
    }
  });

  it("anything that cannot be a code normalises to null", () => {
    for (const typed of ["", "K7QF-2MXD-9HTR", "K7QF-2MXD-9HTR-4W10-AAAA", "K7QF-2MXD-9HTR-4W1U", "K7QF-2MXD-9HTR-4W1!", "é".repeat(16)]) {
      expect(normalizeResetCode(typed)).toBeNull();
    }
  });

  it("is stored as a plain SHA-256 and compared in a way that needs both to be whole hashes", () => {
    const hash = hashResetCode("K7QF2MXD9HTR4W10");
    expect(hash).toBe(createHash("sha256").update("K7QF2MXD9HTR4W10").digest("hex"));
    expect(resetCodeHashesEqual(hash, hash)).toBe(true);
    expect(resetCodeHashesEqual(hash, hashResetCode("K7QF2MXD9HTR4W11"))).toBe(false);
    expect(resetCodeHashesEqual(hash, "")).toBe(false);
    expect(resetCodeHashesEqual(hash.slice(0, 32), hash.slice(0, 32))).toBe(false);
    expect(resetCodeHashesEqual("not hex at all", hash)).toBe(false);
  });

  it("lives a day and may be tried ten times", () => {
    expect(RESET_CODE_TTL_MS).toBe(24 * 60 * 60 * 1000);
    expect(RESET_CODE_MAX_ATTEMPTS).toBe(10);
  });
});

describe("hash gate", () => {
  /** A job that stays running until the test releases it. */
  function job() {
    let release!: () => void;
    const done = new Promise<void>((r) => (release = r));
    let started = false;
    return {
      work: async () => {
        started = true;
        await done;
      },
      release,
      started: () => started,
    };
  }
  const tick = () => new Promise((r) => setImmediate(r));

  it("defaults: two at a time, sixteen waiting", () => {
    expect({ HASH_CONCURRENCY, HASH_QUEUE_MAX }).toEqual({ HASH_CONCURRENCY: 2, HASH_QUEUE_MAX: 16 });
  });

  it("runs at most `concurrency` jobs at once and starts the next when one finishes, in order", async () => {
    const gate = createHashGate(2, 10);
    const jobs = [job(), job(), job(), job()];
    const runs = jobs.map((j) => gate.run(j.work));
    await tick();
    expect(jobs.map((j) => j.started())).toEqual([true, true, false, false]);

    jobs[0]!.release();
    await runs[0];
    await tick();
    expect(jobs.map((j) => j.started())).toEqual([true, true, true, false]);

    jobs[1]!.release();
    jobs[2]!.release();
    await tick();
    expect(jobs[3]!.started()).toBe(true);
    jobs[3]!.release();
    await Promise.all(runs);
  });

  it("refuses at once when the queue is full — and takes work again once it drains", async () => {
    const gate = createHashGate(1, 2);
    const jobs = [job(), job(), job()];
    const runs = jobs.map((j) => gate.run(j.work));
    await tick();
    // One running, two waiting: the fourth is turned away without waiting.
    const refused = job();
    await expect(gate.run(refused.work)).rejects.toBeInstanceOf(HashGateBusyError);
    expect(refused.started()).toBe(false);

    for (const j of jobs) j.release();
    await Promise.all(runs);
    await expect(gate.run(async () => "ok")).resolves.toBe("ok");
  });

  it("a job that throws gives its slot back", async () => {
    const gate = createHashGate(1, 0);
    await expect(gate.run(async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    await expect(gate.run(async () => "next")).resolves.toBe("next");
  });

  it("returns what the job returns", async () => {
    await expect(createHashGate().run(async () => 42)).resolves.toBe(42);
  });
});

describe("access-token cutoffs", () => {
  const T = 1_800_000_000; // a moment, in seconds
  const ms = (seconds: number) => seconds * 1000;

  it("with no cutoff nothing is refused and tokens are dated now", () => {
    const cutoffs = createAccessCutoffs();
    expect(cutoffs.isCut("l_a", T - 10, ms(T))).toBe(false);
    expect(cutoffs.notBeforeSeconds("l_a", ms(T) + 999)).toBe(T);
  });

  it("refuses every token issued up to and including the cutoff second, and no other account's", () => {
    const cutoffs = createAccessCutoffs();
    cutoffs.cut("l_a", ms(T) + 400);
    expect(cutoffs.isCut("l_a", T - 3000, ms(T) + 500)).toBe(true);
    expect(cutoffs.isCut("l_a", T, ms(T) + 500)).toBe(true); // issued earlier in the same second
    expect(cutoffs.isCut("l_a", T + 1, ms(T) + 500)).toBe(false);
    expect(cutoffs.isCut("l_b", T - 3000, ms(T) + 500)).toBe(false);
  });

  it("a token issued straight after the cutoff — even in the same second — is dated past it and works", () => {
    const cutoffs = createAccessCutoffs();
    cutoffs.cut("l_a", ms(T) + 400);
    const iat = cutoffs.notBeforeSeconds("l_a", ms(T) + 450);
    expect(iat).toBe(T + 1);
    expect(cutoffs.isCut("l_a", iat, ms(T) + 450)).toBe(false);
    // Later on, tokens are simply dated now again.
    expect(cutoffs.notBeforeSeconds("l_a", ms(T + 30))).toBe(T + 30);
  });

  it("a second cutoff in the same second also refuses the token dated past the first", () => {
    const cutoffs = createAccessCutoffs();
    cutoffs.cut("l_a", ms(T) + 100);
    const afterFirst = cutoffs.notBeforeSeconds("l_a", ms(T) + 150);
    cutoffs.cut("l_a", ms(T) + 200);
    expect(cutoffs.isCut("l_a", afterFirst, ms(T) + 250)).toBe(true);
    const afterSecond = cutoffs.notBeforeSeconds("l_a", ms(T) + 300);
    expect(afterSecond).toBeGreaterThan(afterFirst);
    expect(cutoffs.isCut("l_a", afterSecond, ms(T) + 300)).toBe(false);
  });

  it("never moves a cutoff backwards", () => {
    const cutoffs = createAccessCutoffs();
    cutoffs.cut("l_a", ms(T + 100));
    cutoffs.cut("l_a", ms(T)); // a clock that stepped back
    expect(cutoffs.isCut("l_a", T + 100, ms(T + 101))).toBe(true);
  });

  it("drops an entry once every token it could refuse has expired, so the table stays small", () => {
    const cutoffs = createAccessCutoffs();
    cutoffs.cut("l_a", ms(T));
    cutoffs.cut("l_b", ms(T));
    expect(cutoffs.size()).toBe(2);
    // Still inside the hour: kept.
    expect(cutoffs.isCut("l_a", T, ms(T + ACCESS_TOKEN_TTL_SECONDS))).toBe(true);
    // Past it: a read drops that account's entry…
    expect(cutoffs.isCut("l_a", T, ms(T + ACCESS_TOKEN_TTL_SECONDS + 1))).toBe(false);
    expect(cutoffs.size()).toBe(1);
    // …and the next write sweeps the rest.
    cutoffs.cut("l_c", ms(T + ACCESS_TOKEN_TTL_SECONDS + 1));
    expect(cutoffs.size()).toBe(1);
  });

  it("hydrates unexpired persisted cutoffs and ignores spent entries", () => {
    const cutoffs = createAccessCutoffs();
    const loaded = cutoffs.hydrate(
      [
        { uid: "l_live", cutoffSeconds: T - 60 },
        { uid: "l_expired", cutoffSeconds: T - ACCESS_TOKEN_TTL_SECONDS - 5 },
      ],
      ms(T)
    );
    expect(loaded).toBe(1);
    expect(cutoffs.isCut("l_live", T - 60, ms(T))).toBe(true);
    expect(cutoffs.isCut("l_live", T - 59, ms(T))).toBe(false);
    expect(cutoffs.isCut("l_expired", T - ACCESS_TOKEN_TTL_SECONDS - 5, ms(T))).toBe(false);
    cutoffs.clear();
    expect(cutoffs.size()).toBe(0);
  });
});
