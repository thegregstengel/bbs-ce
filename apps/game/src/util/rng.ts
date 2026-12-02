import { randomInt } from "node:crypto";

const MAX = 281474976710655; // 2^48 - 1, node:crypto randomInt's ceiling

/** Uniform [0,1) from the CSPRNG. Domain logic takes injected RNG; routers pass this. */
export function csprngUniform(): number {
  return randomInt(0, MAX) / MAX;
}
