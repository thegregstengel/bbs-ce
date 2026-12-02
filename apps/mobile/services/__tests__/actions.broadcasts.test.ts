/**
 * The admin-broadcast seam.
 *
 * The client half of the interrupt channel (NotificationContext +
 * NotificationModal) survived the Phase 5b seam deletion intact, but its
 * fetch bailed on `isPg()` and the action was a stub returning an empty
 * list — so no 2.0 player has ever been interrupted. These pin the shape
 * the context branches on: the toast/modal split, the priority, and the
 * optional link fields arriving as `undefined` (the interface) rather than
 * `null` (the wire), so `notification.url ? …` renders honestly.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const broadcastsMock = vi.fn();
const dismissMock = vi.fn();

vi.mock("../backend", () => ({
  isPg: () => true,
  trpc: {
    player: {
      broadcasts: { query: (...a: unknown[]) => broadcastsMock(...a) },
      dismissBroadcast: { mutate: (...a: unknown[]) => dismissMock(...a) },
    },
  },
}));

vi.mock("../../config/firebase", () => ({ auth: { currentUser: null } }));

import { getActiveNotifications, dismissPlayerNotification } from "../actions";

const WIRE = {
  id: "9f1b0a2c-0000-4000-8000-000000000001",
  galaxyId: "alpha",
  title: "Server maintenance",
  message: "Read-only at 21:00 ET.",
  style: "modal",
  priority: "warning",
  source: "admin",
  url: null,
  urlLabel: null,
  expiresAt: null,
  createdAt: "2026-08-14T12:00:00.000Z",
  createdBy: "admin-uid",
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("getActiveNotifications", () => {
  it("maps the wire onto the InAppNotification the context renders", async () => {
    broadcastsMock.mockResolvedValue([WIRE]);
    const result = await getActiveNotifications();
    expect(result.ok).toBe(true);
    expect(result.data.notifications).toEqual([
      {
        id: WIRE.id,
        galaxyId: "alpha",
        title: "Server maintenance",
        message: "Read-only at 21:00 ET.",
        style: "modal",
        priority: "warning",
        source: "admin",
        url: undefined,
        urlLabel: undefined,
        expiresAt: undefined,
        createdAt: WIRE.createdAt,
        createdBy: "admin-uid",
      },
    ]);
  });

  it("carries a toast's call to action through", async () => {
    broadcastsMock.mockResolvedValue([
      { ...WIRE, style: "toast", priority: "info", url: "https://example.com", urlLabel: "Patch notes", expiresAt: "2026-08-15T00:00:00.000Z" },
    ]);
    const { data } = await getActiveNotifications();
    expect(data.notifications[0]).toMatchObject({
      style: "toast",
      priority: "info",
      url: "https://example.com",
      urlLabel: "Patch notes",
      expiresAt: "2026-08-15T00:00:00.000Z",
    });
  });

  it("fails soft — the poll must never take the app down", async () => {
    broadcastsMock.mockRejectedValue(new Error("network"));
    const result = await getActiveNotifications();
    expect(result.ok).toBe(false);
    expect(result.message).toContain("network");
  });
});

describe("dismissPlayerNotification", () => {
  it("acknowledges by broadcast id", async () => {
    dismissMock.mockResolvedValue({ dismissed: true });
    const result = await dismissPlayerNotification({ notificationId: WIRE.id });
    expect(result.ok).toBe(true);
    expect(dismissMock).toHaveBeenCalledWith({ broadcastId: WIRE.id });
  });

  it("swallows a failed dismiss into the envelope", async () => {
    dismissMock.mockRejectedValue(new Error("gone"));
    const result = await dismissPlayerNotification({ notificationId: WIRE.id });
    expect(result.ok).toBe(false);
  });
});
