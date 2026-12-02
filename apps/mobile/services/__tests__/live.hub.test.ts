/**
 * Comms-hub leg 2b: ONE live.events stream, multiplexed. The server caps
 * subscriptions per uid, so five consumers must cost one socket subscription.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const subscribe = vi.fn();
const unsubscribe = vi.fn();
vi.mock("../trpc", () => ({
  trpc: { live: { events: { subscribe: (...args: unknown[]) => subscribe(...args) }, presenceStream: { subscribe: vi.fn() } } },
}));

import { subscribeLiveEvents, liveConsumerCount } from "../live";

type Handlers = { onData: (e: unknown) => void; onError: (e: unknown) => void };
const lastHandlers = (): Handlers => subscribe.mock.calls[subscribe.mock.calls.length - 1]![1] as Handlers;

beforeEach(() => {
  subscribe.mockReset();
  unsubscribe.mockReset();
  subscribe.mockImplementation(() => ({ unsubscribe }));
});

describe("shared live stream", () => {
  it("five consumers open ONE subscription and all receive every event", () => {
    const seen: string[][] = [[], [], [], [], []];
    const offs = seen.map((bucket) => subscribeLiveEvents((e) => bucket.push((e as { eventType: string }).eventType)));
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(liveConsumerCount()).toBe(5);

    lastHandlers().onData({ id: 1, eventType: "PortCaptured", private: false, payload: null, at: "" });
    expect(seen.every((b) => b.join() === "PortCaptured")).toBe(true);

    offs.slice(0, 4).forEach((off) => off());
    expect(unsubscribe).not.toHaveBeenCalled();
    offs[4]!();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(liveConsumerCount()).toBe(0);
  });

  it("a consumer for a different galaxy restarts the stream (the server binds enrollment at connect)", () => {
    const off1 = subscribeLiveEvents(() => {}, undefined, { galaxyId: "season-1" });
    expect(subscribe).toHaveBeenCalledTimes(1);
    const off2 = subscribeLiveEvents(() => {}, undefined, { galaxyId: "season-1" });
    expect(subscribe).toHaveBeenCalledTimes(1);
    const off3 = subscribeLiveEvents(() => {}, undefined, { galaxyId: "season-2" });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(subscribe).toHaveBeenCalledTimes(2);
    off1();
    off2();
    off3();
  });

  it("one throwing consumer never starves the others", () => {
    const got: string[] = [];
    const offBad = subscribeLiveEvents(() => {
      throw new Error("boom");
    });
    const offGood = subscribeLiveEvents((e) => got.push((e as { eventType: string }).eventType));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    lastHandlers().onData({ id: 2, eventType: "AdminAnnouncement", private: false, payload: null, at: "" });
    expect(got).toEqual(["AdminAnnouncement"]);
    spy.mockRestore();
    offBad();
    offGood();
  });

  it("a server-ended stream fans the error out and re-arms with backoff while anyone listens", () => {
    vi.useFakeTimers();
    const errors: unknown[] = [];
    const off = subscribeLiveEvents(() => {}, (err) => errors.push(err));
    lastHandlers().onError(new Error("instance recycled"));
    expect(errors).toHaveLength(1);
    expect(subscribe).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2_000);
    expect(subscribe).toHaveBeenCalledTimes(2);
    off();
    vi.useRealTimers();
  });
});
