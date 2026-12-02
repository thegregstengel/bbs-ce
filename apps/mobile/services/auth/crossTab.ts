/**
 * One cookie, many tabs — who may touch the refresh cookie, and when.
 *
 * The server rotates the refresh token on every `auth.refresh` and treats a
 * second use of an old token as theft: it ends the session. The token lives
 * in a cookie, and every tab of the BBS shares that cookie. So if two tabs
 * (or two requests in one tab) refresh at the same moment, both send the same
 * token, the slower one is "reuse", and the player is signed out everywhere.
 *
 * The rule that prevents it: EVERY call that reads or writes the cookie —
 * refresh, sign-in, sign-up, sign-out — runs inside `withLock`, one at a time
 * across the whole browser profile.
 *
 * Why one-at-a-time is enough, with no token passed between tabs: the browser
 * stores a response's `Set-Cookie` before it hands the response to the page.
 * By the time one tab's call resolves and the lock is released, the cookie
 * jar already holds the rotated token, so the next tab's refresh sends the
 * new one and is an ordinary, valid refresh. Each tab keeps its own access
 * token in memory; none is ever shared, stored or broadcast.
 *
 * The lock, in order of preference:
 *   1. `navigator.locks` (Web Locks). Exact, and released by the browser if
 *      the tab dies. BUT it exists only in a secure context — https, or
 *      localhost. A BBS on plain http at a LAN address does not have it.
 *   2. A lease in `localStorage` (`{ owner, until }` — a random tab id and a
 *      time, nothing else). Best effort: two tabs that start within a few
 *      milliseconds of each other settle by write-then-re-read. A lease left
 *      by a tab that died expires by itself.
 *   3. Neither (storage blocked): the call just runs. Requests inside this
 *      page are still serialised by the in-page queue below.
 *
 * Tabs also tell each other "someone signed in" / "someone signed out" so a
 * second tab follows without a reload. Those messages carry the event, the
 * account id and a time — never a token. `BroadcastChannel` when there is
 * one, else a `storage` event.
 */

export type CrossTabEventType = "signed-in" | "signed-out";

export interface CrossTabEvent {
  type: CrossTabEventType;
  /** The account the event is about (`signed-in`), else null. An id, not a secret. */
  uid: string | null;
  /** When the sending tab saw it happen (its clock, ms). */
  at: number;
}

export interface CrossTab {
  /** Run `work` while no other call in this page or any other tab holds the lock. */
  withLock<T>(work: () => Promise<T>): Promise<T>;
  /** Tell the other tabs. Never throws. */
  announce(type: CrossTabEventType, uid: string | null): void;
  /** Hear what other tabs announce (never this tab's own). Returns the unsubscribe. */
  subscribe(listener: (event: CrossTabEvent) => void): () => void;
}

// --- The browser pieces, as parameters so the logic is testable without one ---

export interface LockManagerLike {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface BroadcastChannelLike {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

export interface CrossTabEnvironment {
  locks?: LockManagerLike | undefined;
  storage?: StorageLike | undefined;
  createChannel?: ((name: string) => BroadcastChannelLike) | undefined;
  /** Subscribe to `storage` events from other tabs; returns the unsubscribe. */
  onStorageEvent?: ((listener: (key: string | null, newValue: string | null) => void) => () => void) | undefined;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export const LOCK_NAME = "bbs-auth-cookie";
export const LEASE_KEY = "bbs.auth.lease";
export const EVENT_KEY = "bbs.auth.event";
export const CHANNEL_NAME = "bbs-auth";

/**
 * The longest a call may keep the lock. A request that never answers must not
 * stop every other tab from refreshing for ever; after this the lock is let
 * go (the call itself is still awaited by whoever made it).
 */
export const LOCK_HOLD_MAX_MS = 20_000;
/** How long a storage lease is honoured — longer than any call may hold the lock. */
export const LEASE_MS = LOCK_HOLD_MAX_MS + 5_000;
/** After writing a lease, wait this long and re-read: did another tab write over it? */
const LEASE_SETTLE_MS = 40;
const LEASE_POLL_MS = 100;

interface Lease {
  owner: string;
  until: number;
}

function parseLease(raw: string | null): Lease | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (
      typeof value === "object" && value !== null &&
      typeof (value as Lease).owner === "string" &&
      typeof (value as Lease).until === "number"
    ) {
      return { owner: (value as Lease).owner, until: (value as Lease).until };
    }
  } catch {
    // Not ours, or damaged: treat as no lease.
  }
  return null;
}

function parseEvent(value: unknown): CrossTabEvent | null {
  if (typeof value !== "object" || value === null) return null;
  const source = value as Record<string, unknown>;
  if (source.type !== "signed-in" && source.type !== "signed-out") return null;
  return {
    type: source.type,
    uid: typeof source.uid === "string" ? source.uid : null,
    at: typeof source.at === "number" ? source.at : 0,
  };
}

export function createCrossTab(env: CrossTabEnvironment = {}): CrossTab {
  const now = env.now ?? Date.now;
  const sleep = env.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = env.random ?? Math.random;
  const tabId = `${now().toString(36)}-${Math.floor(random() * 0xffffffff).toString(36)}`;

  // ---- 1. in-page queue: one call at a time inside this page, always ----
  let tail: Promise<unknown> = Promise.resolve();
  function inPage<T>(work: () => Promise<T>): Promise<T> {
    const run = tail.then(work, work);
    tail = run.catch(() => undefined);
    return run;
  }

  /**
   * Start `work`. `held` — what keeps the lock — ends when the work does, or
   * after the maximum hold, whichever is first.
   */
  function bounded<T>(work: () => Promise<T>): { result: Promise<T>; held: Promise<void> } {
    const result = Promise.resolve().then(work);
    const held = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, LOCK_HOLD_MAX_MS);
      const done = (): void => {
        clearTimeout(timer);
        resolve();
      };
      result.then(done, done);
    });
    return { result, held };
  }

  // ---- 2. cross-tab: Web Locks ----
  async function withWebLock<T>(locks: LockManagerLike, work: () => Promise<T>): Promise<T> {
    let started: Promise<T> | null = null;
    try {
      await locks.request(LOCK_NAME, async () => {
        const b = bounded(work);
        started = b.result;
        await b.held;
      });
    } catch (error) {
      // The lock manager itself refused (it can, in an opaque origin). The
      // call must still happen; this page's own queue still orders it.
      if (started === null) return work();
      throw error;
    }
    return started as unknown as Promise<T>;
  }

  // ---- 3. cross-tab: storage lease ----
  async function withLease<T>(storage: StorageLike, work: () => Promise<T>): Promise<T> {
    const giveUpAt = now() + LEASE_MS + 5_000;
    let held = false;
    try {
      for (;;) {
        const current = parseLease(storage.getItem(LEASE_KEY));
        const free = !current || current.until <= now() || current.owner === tabId;
        if (free) {
          storage.setItem(LEASE_KEY, JSON.stringify({ owner: tabId, until: now() + LEASE_MS } satisfies Lease));
          // Two tabs can both see "free" and both write. Last write wins;
          // wait a beat (a different one per tab) and see whose is left.
          await sleep(LEASE_SETTLE_MS + Math.floor(random() * LEASE_SETTLE_MS));
          if (parseLease(storage.getItem(LEASE_KEY))?.owner === tabId) {
            held = true;
            break;
          }
        } else {
          await sleep(LEASE_POLL_MS + Math.floor(random() * LEASE_POLL_MS));
        }
        // Never wait for ever on a lock that is only advisory.
        if (now() >= giveUpAt) break;
      }
    } catch {
      // Storage refused (private mode, quota): carry on without the lease.
    }
    const b = bounded(work);
    const release = (): void => {
      if (!held) return;
      try {
        if (parseLease(storage.getItem(LEASE_KEY))?.owner === tabId) storage.removeItem(LEASE_KEY);
      } catch {
        // It expires by itself.
      }
    };
    void b.held.then(release);
    return b.result;
  }

  function withLock<T>(work: () => Promise<T>): Promise<T> {
    return inPage(() => {
      if (env.locks) {
        const locks = env.locks;
        return withWebLock(locks, work);
      }
      if (env.storage) return withLease(env.storage, work);
      return work();
    });
  }

  // ---- events ----
  const listeners = new Set<(event: CrossTabEvent) => void>();
  function deliver(value: unknown): void {
    const event = parseEvent(value);
    if (!event) return;
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch (error) {
        console.error("[auth] a cross-tab listener threw", error);
      }
    }
  }

  let channel: BroadcastChannelLike | null = null;
  if (env.createChannel) {
    try {
      channel = env.createChannel(CHANNEL_NAME);
      channel.onmessage = (message) => deliver(message.data);
    } catch {
      channel = null;
    }
  }
  if (!channel && env.onStorageEvent) {
    env.onStorageEvent((key, newValue) => {
      if (key !== EVENT_KEY || !newValue) return;
      try {
        deliver(JSON.parse(newValue));
      } catch {
        // Not ours.
      }
    });
  }

  return {
    withLock,
    announce(type, uid) {
      const event: CrossTabEvent = { type, uid, at: now() };
      try {
        if (channel) channel.postMessage(event);
        // The nonce makes two identical events in a row still fire `storage`.
        else if (env.storage) env.storage.setItem(EVENT_KEY, JSON.stringify({ ...event, nonce: random() }));
      } catch {
        // Telling other tabs is a courtesy; each finds out on its own next refresh.
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** The real browser's pieces, each only if it exists and can be touched. */
export function browserCrossTabEnvironment(): CrossTabEnvironment {
  const g = globalThis as {
    navigator?: { locks?: LockManagerLike };
    localStorage?: StorageLike;
    BroadcastChannel?: new (name: string) => BroadcastChannelLike & { unref?: () => void };
    addEventListener?: (type: string, listener: (event: { key: string | null; newValue: string | null }) => void) => void;
    removeEventListener?: (type: string, listener: (event: { key: string | null; newValue: string | null }) => void) => void;
  };

  let locks: LockManagerLike | undefined;
  try {
    const candidate = g.navigator?.locks;
    if (candidate && typeof candidate.request === "function") {
      locks = { request: (name, callback) => candidate.request(name, callback) };
    }
  } catch {
    locks = undefined;
  }

  let storage: StorageLike | undefined;
  try {
    const candidate = g.localStorage;
    if (candidate) {
      // Reading throws where storage is blocked; find out now, not mid-refresh.
      candidate.getItem(LEASE_KEY);
      storage = candidate;
    }
  } catch {
    storage = undefined;
  }

  const Channel = g.BroadcastChannel;
  const createChannel = Channel
    ? (name: string): BroadcastChannelLike => {
        const channel = new Channel(name);
        // Outside a browser (tests) an open channel would keep the process alive.
        channel.unref?.();
        return channel;
      }
    : undefined;

  const onStorageEvent =
    typeof g.addEventListener === "function"
      ? (listener: (key: string | null, newValue: string | null) => void) => {
          const handler = (event: { key: string | null; newValue: string | null }): void =>
            listener(event.key, event.newValue);
          g.addEventListener?.("storage", handler);
          return () => g.removeEventListener?.("storage", handler);
        }
      : undefined;

  return { locks, storage, createChannel, onStorageEvent };
}
