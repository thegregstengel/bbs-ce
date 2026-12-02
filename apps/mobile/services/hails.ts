/**
 * Hails (comms-hub v0.3 §2) — the direct-chat calls, `ok`/`fail` shaped like
 * the rest of services/actions so screens branch on `code` + `details`.
 */
import { trpc } from "./backend";

type AnyRec = Record<string, any>;
const ok = (data: AnyRec, message?: string): AnyRec => ({ ok: true, t: new Date().toISOString(), data, ...(message ? { message } : {}) });
const fail = (err: any, fallback: string): AnyRec => ({
  ok: false,
  t: new Date().toISOString(),
  code: err?.data?.gameCode ?? "ERR_PG",
  ...(err?.data?.details ? { details: err.data.details } : {}),
  message: String(err?.message ?? fallback),
});

export interface HailThread {
  hailId: number;
  other: { playerId: string; handle: string; epithet: string | null; decoratedHandle: string };
  lastMessageAt: string | null;
  preview: string | null;
  unread: number;
}
export interface HailMessage {
  id: number;
  hailId: number;
  authorPlayerId: string;
  handle: string;
  decoratedHandle: string;
  body: string;
  at: string;
}

export async function hailsList(): Promise<AnyRec> {
  try {
    return ok(await trpc.hails.list.query());
  } catch (err: any) {
    return fail(err, "Failed to load your hails");
  }
}

export async function hailsStart(params: { playerId: string }): Promise<AnyRec> {
  try {
    return ok(await trpc.hails.start.mutate({ playerId: params.playerId }));
  } catch (err: any) {
    return fail(err, "Failed to open a hail");
  }
}

export async function hailsSend(params: { hailId: number; body: string }): Promise<AnyRec> {
  try {
    return ok(await trpc.hails.send.mutate({ hailId: params.hailId, body: params.body }));
  } catch (err: any) {
    return fail(err, "Failed to send the hail");
  }
}

export async function hailsThread(params: { hailId: number; before?: number }): Promise<AnyRec> {
  try {
    return ok(await trpc.hails.thread.query({ hailId: params.hailId, limit: 50, ...(params.before ? { before: params.before } : {}) }));
  } catch (err: any) {
    return fail(err, "Failed to load the hail");
  }
}

export async function hailsMarkRead(params: { hailId: number; lastSeenId: number }): Promise<void> {
  try {
    await trpc.hails.markRead.mutate({ hailId: params.hailId, lastSeenId: params.lastSeenId });
  } catch {
    // The next refresh restores the server's count.
  }
}

export async function hailsSearch(params: { q: string }): Promise<AnyRec> {
  try {
    return ok({ results: await trpc.hails.search.query({ q: params.q }) });
  } catch (err: any) {
    return fail(err, "Search failed");
  }
}

export async function hailsReport(params: { messageId: number; reason: string }): Promise<AnyRec> {
  try {
    return ok(await trpc.hails.report.mutate({ messageId: params.messageId, reason: params.reason }), "Report filed — a moderator will review it.");
  } catch (err: any) {
    return fail(err, "Failed to file the report");
  }
}

export async function hailsBlock(params: { playerId: string }): Promise<AnyRec> {
  try {
    return ok(await trpc.hails.block.mutate({ playerId: params.playerId }), "Captain blocked.");
  } catch (err: any) {
    return fail(err, "Failed to block");
  }
}

export async function hailsUnblock(params: { playerId: string }): Promise<AnyRec> {
  try {
    return ok(await trpc.hails.unblock.mutate({ playerId: params.playerId }), "Captain unblocked.");
  } catch (err: any) {
    return fail(err, "Failed to unblock");
  }
}

// ---------------------------------------------------------------------------
// Blocks, app-wide: the Galaxy live tail drops posts from captains I blocked
// without a server round trip. Refreshed on sign-in and whenever a block
// changes; the SERVER filters the hydrate and hails regardless.
// ---------------------------------------------------------------------------
let blockedIds = new Set<string>();
const listeners = new Set<(ids: Set<string>) => void>();

export function isBlocked(playerId: string | null | undefined): boolean {
  return !!playerId && blockedIds.has(playerId);
}

export function onBlocksChanged(listener: (ids: Set<string>) => void): () => void {
  listeners.add(listener);
  listener(blockedIds);
  return () => {
    listeners.delete(listener);
  };
}

export async function refreshBlocks(): Promise<void> {
  try {
    const rows = (await trpc.hails.blocks.query()) as Array<{ playerId: string; handle: string }>;
    blockedIds = new Set(rows.map((r) => r.playerId));
    listeners.forEach((l) => l(blockedIds));
  } catch {
    // Signed out or un-enrolled — keep the last known set.
  }
}
