/**
 * A limit on how many password hashes run at once (AUTH_MODE=local).
 *
 * One scrypt hash is about half a second of one CPU core, and it runs on
 * libuv's thread pool — four threads by default, shared with file reads and
 * DNS lookups. Without a limit, a burst of sign-ins (a flood from many
 * addresses, which the per-address rate bucket cannot stop) would occupy every
 * thread and stall the rest of the server.
 *
 * So: at most HASH_CONCURRENCY hashes run at a time, at most HASH_QUEUE_MAX
 * more wait their turn, and anything beyond that is refused at once with
 * `HashGateBusyError` ("the server is busy, try again"). The worst a flood
 * can do is make SIGNING IN slow or briefly unavailable; players who are
 * already signed in are not touched, because their requests never hash.
 *
 * The refusal depends only on how busy the server is, never on which account
 * was named, so it tells a caller nothing about any account.
 */

/** Hashes running at once: half of libuv's default pool of four. */
export const HASH_CONCURRENCY = 2;
/**
 * Hashes allowed to wait. With two running, the last in a full queue waits
 * for about nine hashes' worth of time — a few seconds on a laptop, which is
 * roughly as long as a person will watch a sign-in spinner.
 */
export const HASH_QUEUE_MAX = 16;

export class HashGateBusyError extends Error {
  constructor() {
    super("HASH_GATE_BUSY");
  }
}

export interface HashGate {
  /** Run `work` when a slot is free. Rejects with HashGateBusyError when the queue is full. */
  run<T>(work: () => Promise<T>): Promise<T>;
}

export function createHashGate(concurrency: number = HASH_CONCURRENCY, queueMax: number = HASH_QUEUE_MAX): HashGate {
  let running = 0;
  const waiting: Array<() => void> = [];

  return {
    async run<T>(work: () => Promise<T>): Promise<T> {
      if (running >= concurrency) {
        if (waiting.length >= queueMax) throw new HashGateBusyError();
        // Woken by a finishing job, which hands its slot over without
        // releasing it — so a newcomer can never jump the queue.
        await new Promise<void>((wake) => waiting.push(wake));
      } else {
        running += 1;
      }
      try {
        return await work();
      } finally {
        const next = waiting.shift();
        if (next) next();
        else running -= 1;
      }
    },
  };
}

/** The one gate every password hash in this process goes through. */
export const passwordHashGate: HashGate = createHashGate();
