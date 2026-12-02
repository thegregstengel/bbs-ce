/**
 * Password hashing for built-in accounts (auth/password.ts) — pure, so every
 * case here runs with a fixed salt and no database.
 *
 * Most cases use a cheap cost (`ln: 4`) to keep the file fast; the real cost
 * is exercised once, and the point of storing parameters with the hash — an
 * old, cheaper hash keeps verifying after the default is raised — is a test
 * of its own.
 */
import { describe, expect, it } from "vitest";
import {
  PASSWORD_HASH_PARAMS,
  PASSWORD_SALT_BYTES,
  hashPassword,
  parsePasswordHash,
  verifyPassword,
  type ScryptParams,
} from "../auth/password.js";

const CHEAP: ScryptParams = { ln: 4, r: 8, p: 1 };
const SALT_A = Buffer.alloc(PASSWORD_SALT_BYTES, 0xa1);
const SALT_B = Buffer.alloc(PASSWORD_SALT_BYTES, 0xb2);

describe("hashPassword", () => {
  it("writes a PHC string that carries its parameters and salt", async () => {
    const stored = await hashPassword("correct horse battery", SALT_A, CHEAP);
    expect(stored).toMatch(/^\$scrypt\$ln=4,r=8,p=1\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/);
    const parsed = parsePasswordHash(stored)!;
    expect(parsed.params).toEqual(CHEAP);
    expect(parsed.salt.equals(SALT_A)).toBe(true);
    expect(parsed.hash.length).toBe(32);
    // The password itself is nowhere in what gets stored.
    expect(stored).not.toContain("correct");
  });

  it("is deterministic for one salt and different for another (the salt is the only randomness)", async () => {
    const one = await hashPassword("correct horse battery", SALT_A, CHEAP);
    const again = await hashPassword("correct horse battery", SALT_A, CHEAP);
    const otherSalt = await hashPassword("correct horse battery", SALT_B, CHEAP);
    expect(again).toBe(one);
    expect(otherSalt).not.toBe(one);
  });

  it("refuses a salt shorter than the per-account size", async () => {
    await expect(hashPassword("correct horse battery", Buffer.alloc(8), CHEAP)).rejects.toThrow(/salt/);
  });

  it("uses the production cost by default (N=2^15, r=8, p=3)", async () => {
    expect(PASSWORD_HASH_PARAMS).toEqual({ ln: 15, r: 8, p: 3 });
    const stored = await hashPassword("correct horse battery", SALT_A);
    expect(stored.startsWith("$scrypt$ln=15,r=8,p=3$")).toBe(true);
    expect(await verifyPassword("correct horse battery", stored)).toBe(true);
    expect(await verifyPassword("correct horse batterz", stored)).toBe(false);
  });
});

describe("verifyPassword", () => {
  it("accepts the right password and rejects a wrong one", async () => {
    const stored = await hashPassword("correct horse battery", SALT_A, CHEAP);
    expect(await verifyPassword("correct horse battery", stored)).toBe(true);
    expect(await verifyPassword("Correct horse battery", stored)).toBe(false); // case matters
    expect(await verifyPassword("correct horse battery ", stored)).toBe(false); // nothing is trimmed
    expect(await verifyPassword("", stored)).toBe(false);
  });

  it("reads the cost from the STORED string — a hash made at an older cost still verifies", async () => {
    const older = await hashPassword("correct horse battery", SALT_A, { ln: 5, r: 4, p: 2 });
    expect(older.startsWith("$scrypt$ln=5,r=4,p=2$")).toBe(true);
    expect(await verifyPassword("correct horse battery", older)).toBe(true);
    expect(await verifyPassword("wrong", older)).toBe(false);
  });

  it("treats visually identical passwords as the same password (NFKC)", async () => {
    const composed = "café-au-lait-10"; // é as one code point
    const decomposed = "café-au-lait-10"; // e + combining accent
    expect(composed).not.toBe(decomposed);
    const stored = await hashPassword(composed, SALT_A, CHEAP);
    expect(await verifyPassword(decomposed, stored)).toBe(true);
  });

  it("answers false — never throws — for a stored value that is not one of ours", async () => {
    for (const junk of [
      "",
      "hunter2-plain-text",
      "$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA",
      "$scrypt$ln=4,r=8,p=1$onlyonesegment",
      "$scrypt$ln=4,r=8,p=1$$",
      "$scrypt$ln=x,r=8,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA",
    ]) {
      expect(parsePasswordHash(junk)).toBeNull();
      expect(await verifyPassword("anything", junk)).toBe(false);
    }
  });

  it("refuses stored parameters big enough to hurt the server", async () => {
    const good = await hashPassword("correct horse battery", SALT_A, CHEAP);
    const [, , , salt, hash] = good.split("$");
    // A row someone edited to ask for 2^30 iterations, or absurd r / p.
    for (const params of ["ln=30,r=8,p=1", "ln=4,r=99,p=1", "ln=4,r=8,p=99", "ln=0,r=8,p=1"]) {
      const hostile = `$scrypt$${params}$${salt}$${hash}`;
      expect(parsePasswordHash(hostile)).toBeNull();
      expect(await verifyPassword("correct horse battery", hostile)).toBe(false);
    }
  });

  it("rejects a hash whose stored bytes were altered", async () => {
    const stored = await hashPassword("correct horse battery", SALT_A, CHEAP);
    // Change the FIRST character of the hash segment (all six of its bits are data).
    const at = stored.lastIndexOf("$") + 1;
    const altered = stored.slice(0, at) + (stored[at] === "A" ? "B" : "A") + stored.slice(at + 1);
    expect(parsePasswordHash(altered)).not.toBeNull();
    expect(await verifyPassword("correct horse battery", altered)).toBe(false);
  });
});
