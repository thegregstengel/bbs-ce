/**
 * The cookie lock and the tab-to-tab messages (services/auth/crossTab.ts).
 *
 * Two "tabs" here are two `createCrossTab` instances sharing one fake lock
 * manager, one fake storage or one fake channel — which is exactly what two
 * real tabs share.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EVENT_KEY,
  LEASE_KEY,
  LEASE_MS,
  LOCK_HOLD_MAX_MS,
  LOCK_NAME,
  createCrossTab,
  type BroadcastChannelLike,
  type CrossTabEvent,
  type LockManagerLike,
  type StorageLike,
} from "../crossTab";

/** A lock manager with the Web Locks contract: one holder per name, FIFO. */
function fakeLocks(): LockManagerLike & { names: string[] } {
  const tails = new Map<string, Promise<unknown>>();
  const names: string[] = [];
  return {
    names,
    request<T>(name: string, callback: () => Promise<T>): Promise<T> {
      names.push(name);
      const previous = tails.get(name) ?? Promise.resolve();
      const run = previous.then(callback, callback);
      tails.set(name, run.catch(() => undefined));
      return run;
    },
  };
}

function fakeStorage() {
  const data = new Map<string, string>();
  const writes: Array<[string, string]> = [];
  const listeners = new Set<(key: string | null, value: string | null) => void>();
  const storage: StorageLike = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
      writes.push([key, value]);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
  return { storage, data, writes, listeners };
}

/** One BroadcastChannel "bus": a message reaches every OTHER channel on it. */
function fakeBus() {
  const channels: BroadcastChannelLike[] = [];
  const posted: unknown[] = [];
  return {
    posted,
    create: (): BroadcastChannelLike => {
      const channel: BroadcastChannelLike = {
        onmessage: null,
        postMessage(message) {
          posted.push(message);
          for (const other of channels) if (other !== channel) other.onmessage?.({ data: message });
        },
      };
      channels.push(channel);
      return channel;
    },
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("inside one page", () => {
  it("calls run one at a time, in order, even with no cross-tab lock at all", async () => {
    const tab = createCrossTab({});
    const order: string[] = [];
    const first = deferred();
    const a = tab.withLock(async () => {
      order.push("a:start");
      await first.promise;
      order.push("a:end");
    });
    const b = tab.withLock(async () => {
      order.push("b:start");
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(["a:start"]);
    first.resolve();
    await Promise.all([a, b]);
    expect(order).toEqual(["a:start", "a:end", "b:start"]);
  });

  it("a call that fails does not jam the queue, and its error reaches its caller", async () => {
    const tab = createCrossTab({});
    await expect(tab.withLock(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    await expect(tab.withLock(async () => "next")).resolves.toBe("next");
  });
});

describe("across tabs, with Web Locks", () => {
  it("two tabs never run their calls at the same time", async () => {
    const locks = fakeLocks();
    const tabA = createCrossTab({ locks });
    const tabB = createCrossTab({ locks });
    let inside = 0;
    let most = 0;
    const gate = deferred();
    const work = async () => {
      inside += 1;
      most = Math.max(most, inside);
      await gate.promise;
      inside -= 1;
    };
    const a = tabA.withLock(work);
    const b = tabB.withLock(work);
    await vi.advanceTimersByTimeAsync(0);
    expect(inside).toBe(1);
    gate.resolve();
    await Promise.all([a, b]);
    expect(most).toBe(1);
    expect(locks.names).toEqual([LOCK_NAME, LOCK_NAME]);
  });

  it("returns the call's result and passes its error on", async () => {
    const tab = createCrossTab({ locks: fakeLocks() });
    await expect(tab.withLock(async () => 42)).resolves.toBe(42);
    await expect(tab.withLock(async () => { throw new Error("no"); })).rejects.toThrow("no");
  });

  it("a call that never answers lets go of the lock after the maximum hold", async () => {
    const locks = fakeLocks();
    const tabA = createCrossTab({ locks });
    const tabB = createCrossTab({ locks });
    void tabA.withLock(() => new Promise<void>(() => {})); // hangs for ever
    const ran = vi.fn(async () => "b");
    const b = tabB.withLock(ran);
    await vi.advanceTimersByTimeAsync(LOCK_HOLD_MAX_MS - 1);
    expect(ran).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    await expect(b).resolves.toBe("b");
  });

  it("if the lock manager itself refuses, the call still happens", async () => {
    const locks: LockManagerLike = { request: () => Promise.reject(new Error("SecurityError")) };
    const tab = createCrossTab({ locks });
    await expect(tab.withLock(async () => "ran")).resolves.toBe("ran");
  });

  it("uses no storage at all", async () => {
    const { storage, writes } = fakeStorage();
    const tab = createCrossTab({ locks: fakeLocks(), storage, createChannel: fakeBus().create });
    await tab.withLock(async () => undefined);
    tab.announce("signed-in", "l_abc");
    expect(writes).toEqual([]);
  });
});

describe("across tabs, without Web Locks (plain http on a LAN address): the storage lease", () => {
  it("two tabs never run their calls at the same time", async () => {
    const { storage } = fakeStorage();
    let seed = 0;
    const random = () => ((seed += 0.37) % 1);
    const tabA = createCrossTab({ storage, random });
    const tabB = createCrossTab({ storage, random });
    let inside = 0;
    let most = 0;
    const work = async () => {
      inside += 1;
      most = Math.max(most, inside);
      await new Promise((resolve) => setTimeout(resolve, 300));
      inside -= 1;
    };
    const a = tabA.withLock(work);
    const b = tabB.withLock(work);
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all([a, b]);
    expect(most).toBe(1);
  });

  it("the lease is a tab id and a time — and is removed afterwards", async () => {
    const { storage, data, writes } = fakeStorage();
    const tab = createCrossTab({ storage });
    const done = tab.withLock(async () => "ok");
    await vi.advanceTimersByTimeAsync(1_000);
    await done;
    expect(writes.length).toBeGreaterThan(0);
    for (const [key, value] of writes) {
      expect(key).toBe(LEASE_KEY);
      expect(Object.keys(JSON.parse(value)).sort()).toEqual(["owner", "until"]);
    }
    expect(data.has(LEASE_KEY)).toBe(false);
  });

  it("a lease left by a tab that died is taken over once it expires", async () => {
    const { storage } = fakeStorage();
    storage.setItem(LEASE_KEY, JSON.stringify({ owner: "dead-tab", until: Date.now() + LEASE_MS }));
    const tab = createCrossTab({ storage });
    const ran = vi.fn(async () => "ok");
    const done = tab.withLock(ran);
    await vi.advanceTimersByTimeAsync(LEASE_MS - 1_000);
    expect(ran).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(done).resolves.toBe("ok");
  });

  it("storage that throws does not stop the call", async () => {
    const storage: StorageLike = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {},
    };
    const tab = createCrossTab({ storage });
    await expect(tab.withLock(async () => "ran")).resolves.toBe("ran");
  });
});

describe("telling other tabs", () => {
  it("a BroadcastChannel message reaches the other tab, not the sender, and carries no token", async () => {
    const bus = fakeBus();
    const tabA = createCrossTab({ createChannel: bus.create, now: () => 1_000 });
    const tabB = createCrossTab({ createChannel: bus.create });
    const heardA: CrossTabEvent[] = [];
    const heardB: CrossTabEvent[] = [];
    tabA.subscribe((e) => heardA.push(e));
    tabB.subscribe((e) => heardB.push(e));

    tabA.announce("signed-in", "l_abc");
    tabA.announce("signed-out", null);

    expect(heardA).toEqual([]);
    expect(heardB).toEqual([
      { type: "signed-in", uid: "l_abc", at: 1_000 },
      { type: "signed-out", uid: null, at: 1_000 },
    ]);
    for (const message of bus.posted) {
      expect(Object.keys(message as object).sort()).toEqual(["at", "type", "uid"]);
    }
  });

  it("without BroadcastChannel it goes through a storage event", () => {
    const { storage, writes } = fakeStorage();
    let fire: (key: string | null, value: string | null) => void = () => {};
    const tabB = createCrossTab({ storage, onStorageEvent: (listener) => { fire = listener; return () => {}; } });
    const heard: CrossTabEvent[] = [];
    tabB.subscribe((e) => heard.push(e));

    const tabA = createCrossTab({ storage, now: () => 5 });
    tabA.announce("signed-out", null);
    const [key, value] = writes[writes.length - 1]!;
    expect(key).toBe(EVENT_KEY);
    expect(Object.keys(JSON.parse(value)).sort()).toEqual(["at", "nonce", "type", "uid"]);

    fire(key, value); // what the browser does in the OTHER tab
    fire("some.other.key", value);
    fire(EVENT_KEY, "not json");
    expect(heard).toEqual([{ type: "signed-out", uid: null, at: 5 }]);
  });

  it("ignores messages that are not ours, and unsubscribing stops delivery", () => {
    const bus = fakeBus();
    const tabA = createCrossTab({ createChannel: bus.create });
    const tabB = createCrossTab({ createChannel: bus.create });
    const heard: CrossTabEvent[] = [];
    const stop = tabB.subscribe((e) => heard.push(e));
    const raw = bus.create();
    raw.postMessage({ type: "something-else" });
    raw.postMessage("text");
    raw.postMessage(null);
    expect(heard).toEqual([]);
    stop();
    tabA.announce("signed-out", null);
    expect(heard).toEqual([]);
  });

  it("announcing never throws, whatever the channel does", () => {
    const tab = createCrossTab({
      createChannel: () => ({ onmessage: null, postMessage: () => { throw new Error("closed"); } }),
    });
    expect(() => tab.announce("signed-out", null)).not.toThrow();
  });
});
