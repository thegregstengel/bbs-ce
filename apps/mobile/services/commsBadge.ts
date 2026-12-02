/**
 * Comms badge — the unread counts behind the Comms tab dot and the channel
 * chips (comms-hub proposal v0.3 §1.3). Same shape as mailBadge: a tiny
 * module-level pub/sub so the tab bar and the chip row subscribe without a
 * context. The SERVER owns the truth (comms.unread, per-player watermarks);
 * this caches it, applies optimistic bumps from the live stream, and clears
 * a channel the moment its view marks it read.
 */
import { trpc } from "./backend";

export type CommsChannel = "galaxy" | "corp" | "hails";
/** What can be bumped locally: the three channels plus unseen @mentions (badge the Galaxy chip). */
export type CommsBumpable = CommsChannel | "mentions";
export interface CommsUnread {
  galaxy: number;
  corp: number;
  hails: number;
  /** Unseen @mentions — they badge the Galaxy chip beside your dispatches. */
  mentions: number;
  /** Watermarks the counts were taken against — rows above them are "unseen". */
  lastSeen: { galaxy: number; corp: number; hails: number };
}

const EMPTY: CommsUnread = { galaxy: 0, corp: 0, hails: 0, mentions: 0, lastSeen: { galaxy: 0, corp: 0, hails: 0 } };
let unread: CommsUnread = EMPTY;
const listeners = new Set<(u: CommsUnread) => void>();

function publish(next: CommsUnread): void {
  unread = next;
  listeners.forEach((l) => l(next));
}

export function getCommsUnread(): CommsUnread {
  return unread;
}

export function commsUnreadTotal(u: CommsUnread = unread): number {
  return u.galaxy + u.corp + u.hails + u.mentions;
}

export function onCommsUnread(listener: (u: CommsUnread) => void): () => void {
  listeners.add(listener);
  listener(unread);
  return () => {
    listeners.delete(listener);
  };
}

/** Re-read the server's answer (sign-in, tab switch, every few minutes, after a private live event). */
export async function refreshCommsUnread(): Promise<void> {
  try {
    publish((await trpc.comms.unread.query()) as CommsUnread);
  } catch {
    // Signed out, un-enrolled or unreachable — keep the last known value.
  }
}

/** A live row arrived for a channel that is NOT on screen: count it now, the server agrees on the next refresh. */
export function bumpCommsUnread(channel: CommsBumpable, by = 1): void {
  publish({ ...unread, [channel]: Math.min(99, unread[channel] + by) });
}

/**
 * The channel is on screen and its newest row id is `lastSeenId`: clear the
 * badge locally and move the server watermark. Monotonic server-side, so a
 * stale id is harmless.
 */
export async function markCommsRead(channel: CommsChannel, lastSeenId: number): Promise<void> {
  if (!Number.isFinite(lastSeenId) || lastSeenId <= unread.lastSeen[channel]) {
    if (unread[channel] !== 0) publish({ ...unread, [channel]: 0 });
    return;
  }
  publish({ ...unread, [channel]: 0, lastSeen: { ...unread.lastSeen, [channel]: lastSeenId } });
  try {
    await trpc.comms.markRead.mutate({ channel, lastSeenId });
    // A refresh that raced this write (tab switch, private live event) may
    // have republished the pre-write count. The server is consistent now:
    // re-zero anything at or below the id we just marked.
    if (unread[channel] !== 0 && unread.lastSeen[channel] <= lastSeenId) {
      publish({ ...unread, [channel]: 0, lastSeen: { ...unread.lastSeen, [channel]: lastSeenId } });
    }
  } catch {
    // The next refresh restores the server's count if the write was lost.
  }
}

/** The Galaxy channel is on screen: every unseen mention is seen. */
export async function markMentionsSeen(): Promise<void> {
  if (unread.mentions !== 0) publish({ ...unread, mentions: 0 });
  try {
    await trpc.comms.markMentionsSeen.mutate();
    if (unread.mentions !== 0) publish({ ...unread, mentions: 0 }); // same race as markCommsRead
  } catch {
    // The next refresh restores the server's count if the write was lost.
  }
}
