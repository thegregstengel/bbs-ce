import { describe, expect, it } from "vitest";
import { poolMaxFrom } from "../client.js";

describe("DB_POOL_MAX", () => {
  it("defaults to 10 when unset, empty or not a positive integer", () => {
    expect(poolMaxFrom(undefined)).toBe(10);
    expect(poolMaxFrom("")).toBe(10);
    expect(poolMaxFrom("0")).toBe(10);
    expect(poolMaxFrom("-3")).toBe(10);
    expect(poolMaxFrom("2.5")).toBe(10);
    expect(poolMaxFrom("lots")).toBe(10);
  });

  it("honours a positive integer", () => {
    expect(poolMaxFrom("5")).toBe(5);
    expect(poolMaxFrom("20")).toBe(20);
  });
});
